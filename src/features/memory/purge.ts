/**
 * Purge of one memory entry: every place OMC keeps its text, found from the entry id.
 *
 * planPurge only reads and returns the list of items. purgeEntry runs the items in a fixed order, each one again checked
 * when it runs, and returns what is still left. A run that stops half way leaves a state that planPurge reads again: every
 * item is found from the entry id and the files themselves, so the next run finishes the purge.
 *
 * An entry is either in the wiki of the project (scope project) or in the global library (scope global). A global entry of the home
 * directory, which is in no project, reads no project memory and creates no .omc folder. Before the page of
 * a purged entry is removed, its deletion marker is recorded (recordDeletion), so another device does not bring it back
 * without asking. An entry that only its archived copy holds is marked from that copy. The marker keeps a key and a digest, never the text.
 * The claims of the entry are marked the same way (recordClaimDeletion) when a claim deletion is tracked here (claimDeletionsTrackedHere): with the
 * claims consent, or with claim sync state the project already holds. Otherwise a purge changes nothing about claims beyond their files and receipts.
 *
 * Locations, relative to the .omc directory of the project (memoryStateRoot), or to the global library (globalWikiDir):
 *   wiki/<id>                       the entry (the global library has the same layout)
 *   wiki/<other>.md                 pages whose superseded_by names the entry: the field is dropped, the page stays superseded
 *   wiki/archive/<id>               the entry after a merge archived it
 *   wiki/.history/<slug>/           every stored version, archived ones included
 *   wiki/.receipts/*.json           operation receipts that name the entry or one of its claims
 *   wiki/claims/<id>.md             claims whose subject, from or to is the entry (project only)
 *   wiki/log.md                     log blocks that name the entry under Pages
 *   wiki/index.md                   regenerated once the entry is gone
 *   wiki-shared/*.md                the team copies of the entry, in the .omc of the project checkout (project only): every team file
 *                                   that carries the entry's tag for a key of this memory, under any name. The tag comes from the id
 *                                   and the keys, so the copies are found with or without the page. A file without the tag is never
 *                                   removed
 *   state/memory-sync/conflicts/    conflict copies of the entry, and of its claims when the claims are shared here
 *   state/memory-publish/queue/     queued copies of the entry body, while publishing is on (project only)
 *   state/memory-recall.json        recall state: injected previews (legacy file)
 *   state/sessions/<id>/memory-recall.json   recall state per session
 *   global-memory/state/memory-recall.json, global-memory/state/sessions/<id>/memory-recall.json
 *                                   recall state of the library, for a global entry
 *   state/recall/<digest>.json      pending recall handles: their items that name the entry
 *   global-memory/state/recall/<digest>.json   pending recall handles of the library and of the home directory, for a global entry
 *   state/index/memory.db*          the search index, removed whole and built again on the next search; its lock files stay, with a build in progress
 *   global library state/index/memory.db*   the library's search index, removed whole for a global entry and built again on the next search; its lock files stay
 *   approvals (global store)        the approval of the entry: this project's, or the library's for a global entry
 *
 * A global entry is also looked for in the recall state, the conflict copies and the search index of every registered
 * project, since those hold its text as well; a registered checkout that is not on disk is named in unavailable. Links are never followed:
 * a link on any of these paths refuses the purge, except in the team folder, where it is named in skipped and the rest of the purge goes on.
 * Nothing outside the memory of the project, the global library and the registered projects is removed, except the approval
 * of the entry in the global store: this project's approval for a project entry, the library's approval for a global entry.
 * A change that fails in another registered project is named in the result and the rest of the purge goes on; a change that fails in
 * this project or in the library stops the purge and is returned as the error of the result, with the items that did not run.
 *
 * The rows of other stores that hold a copy are not items of a purge: removeCopyRows removes only the rows it is given, and each one
 * only while the line or database row still holds the text the list showed.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats, unlinkSync } from 'fs';
import { basename, dirname, join, sep } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { lockPathFor } from '../../lib/file-lock.js';
import { type FtsDatabase, openFtsDatabase } from '../../lib/fts-store.js';
import { claimDeletionsTrackedHere, copyName } from '../memory-bundle/import.js';
import { pageElement } from '../memory-bundle/collect.js';
import { recordClaimDeletion, recordDeletion } from '../memory-bundle/sync.js';
import { listClaims, readClaim } from '../../hooks/wiki/claims.js';
import { historyDirFor, removeAllHistoryUnsafe, sha256Hex, unsafePageFilename } from '../../hooks/wiki/history.js';
import { RECEIPTS_DIR } from '../../hooks/wiki/lifecycle.js';
import { globalIndexDir, globalWikiDir } from '../../hooks/wiki/memory-index.js';
import {
  getWikiDir,
  isPageFilename,
  listPages,
  readPage,
  readPageFile,
  serializePage,
  titleToSlug,
  updateIndexUnsafe,
  withWikiLock,
  type WikiRoot,
} from '../../hooks/wiki/storage.js';
import { memoryStateRoot, noProjectOf, resolveMemoryLocation } from '../../lib/memory-location.js';
import { approvalStorePath, GLOBAL_STORAGE_KEY, revokeApproval, revokeGlobalApproval } from './approvals.js';
import { globalWikiOf } from './global.js';
import { listProjects, projectStorageKey, resolveProject } from './projects.js';
import { listPublishQueue, publishQueueDir, readPublishEntry } from '../memory-publish/queue.js';
import { teamCopiesOfEntry, teamSharedFolderOf } from './team.js';
import { readTeamKeys, teamTagIn } from './team-link.js';

/** Thrown when a purge is refused: a bad id, a link on the way, or a project that cannot be placed. Nothing is removed. */
export class PurgeError extends Error {}

/** Thrown when the id differs from the entry's file name on disk only in letter case. The name on disk is in the message. */
export class PurgeNameError extends PurgeError {}

/** Where an entry is: the wiki of the project, or the global library. */
export type PurgeScope = 'project' | 'global';

/**
 * What a skipped place is: another registered project whose memory could not be read; another registered project where a change failed,
 * so the entry is still in it; a copy of this entry in the team folder that cannot be matched because the team key file is missing; a
 * team folder file that cannot be read.
 */
export type PurgeSkipKind = 'project' | 'failed' | 'without-keys' | 'unreadable';

/** A place whose memory could not be read or changed, with the reason. Its text is not checked. */
export interface PurgeSkip {
  kind: PurgeSkipKind;
  path: string;
  reason: string;
}

export type PurgeKind =
  | 'receipt'
  | 'claim'
  | 'recall'
  | 'recall-handle'
  | 'conflict'
  | 'publish'
  | 'log'
  | 'page'
  | 'archive'
  | 'history'
  | 'index'
  | 'shared'
  | 'predecessor'
  | 'index-db'
  | 'approval';

export interface PurgeItem {
  kind: PurgeKind;
  /** The file or directory the item changes; for an approval, the global store that holds it */
  path: string;
}

export interface PurgePlan {
  /** Where the entry is: the wiki of the project, or the global library */
  scope: PurgeScope;
  /** Project root: where the project wiki, its claims, its team copy and its publish queue live */
  root: string;
  /** The .omc directory that holds the memory of the project; null for a global entry of the home directory, which has no project */
  stateRoot: string | null;
  /** For a global entry: the .omc directories of the other registered projects, which may hold its text in their state */
  otherStateRoots: string[];
  /**
   * For a global entry: the registered checkouts that are not on disk. They are left out of the run and named in the plan; they do not
   * count as skipped.
   */
  unavailable: string[];
  /** Places whose memory could not be read: the other registered projects (global entry) and the team folder (project entry) */
  skipped: PurgeSkip[];
  /** Entry id: the file name of the page */
  id: string;
  items: PurgeItem[];
}

export interface PurgeResult {
  /** Items the run changed, in the order it ran them */
  done: PurgeItem[];
  /** Items that still hold the entry. Empty when the purge is complete. After a stop, the items from the stop on, none of them changed. */
  remaining: PurgeItem[];
  /** Items of other registered projects that could not be changed, with the reason. The rest of the purge ran. */
  skipped: PurgeSkip[];
  /** Why the run stopped in this project, when it did. The items after the stop did not run. */
  error?: string;
}

/** What a plan names, without its items. */
type PurgeTarget = Omit<PurgePlan, 'items' | 'skipped'>;

/**
 * The order the items run in. Receipts and the recall state name claims by id, so they go before the claims; the claims
 * go last, once nothing else needs their ids. A team copy is found by the id and the keys of the memory, so it needs no page;
 * it goes before the page like the other items that name the entry.
 * A predecessor is found by the id of the replacement, so it needs no page and goes after the page.
 */
const ORDER: readonly PurgeKind[] = [
  'receipt',
  'recall',
  'recall-handle',
  'conflict',
  'publish',
  'shared',
  'log',
  'page',
  'predecessor',
  'archive',
  'history',
  'index',
  'claim',
  'index-db',
  'approval',
];
const WIKI_KINDS: ReadonlySet<PurgeKind> = new Set<PurgeKind>([
  'receipt',
  'claim',
  'log',
  'page',
  'predecessor',
  'archive',
  'history',
  'index',
  'shared',
]);

const LOG_FILE = 'log.md';
const INDEX_FILE = 'index.md';
const ARCHIVE_DIR = 'archive';
const CLAIMS_DIR = 'claims';
const OMC_DIR = '.omc';
const RESERVED_NAMES = new Set(['index.md', 'log.md', 'environment.md', 'schema.md']);
const CLAIM_LINK_FIELDS = ['subject', 'from', 'to'] as const;
const RECALL_MAPS = ['injected', 'freeInjected', 'pointed', 'seen'] as const;

/**
 * Plans the purge of an entry. Reads only: nothing is created, changed or removed. A global entry is also looked for in the memory
 * of the other registered projects, unless otherProjects is false: then only the library and this project are read.
 */
export function planPurge(
  project: string,
  id: string,
  scope: PurgeScope = 'project',
  otherProjects = scope === 'global',
): PurgePlan {
  const checked = entryIdOf(id);
  const { root, stateRoot } = placeOf(project, scope);
  refuseOtherCase(scope === 'global' ? globalWikiOf(root) : root, checked);
  const others = scope === 'global' && otherProjects ? otherStateRootsOf(stateRoot) : { roots: [], unavailable: [], skipped: [] };
  const target: PurgeTarget = { scope, root, stateRoot, otherStateRoots: others.roots, unavailable: others.unavailable, id: checked };
  const found = scan(target);
  return { ...target, skipped: [...others.skipped, ...found.skipped], items: found.items };
}

/**
 * Where the purge runs: the project of the directory, and its .omc folder. A global entry of the home directory (a directory in no project)
 * has no project memory, so only the library and the other registered projects are read and no .omc folder is looked at. Any other
 * directory must be a project, as it must for the other commands.
 */
function placeOf(project: string, scope: PurgeScope): { root: string; stateRoot: string | null } {
  const home = scope === 'global' ? noProjectOf(project) : null;
  if (home !== null && home.kind === 'home') return { root: home.dir, stateRoot: null };
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new PurgeError(location.reason);
  return { root: location.projectRoot, stateRoot: memoryStateRoot(location.projectRoot) };
}

/**
 * Refuses an id that differs from the file name of the entry on disk only in letter case: the wiki and its archive are read, and the name
 * on disk is given in the message. An id that is on disk as written, in either folder, is not refused.
 */
function refuseOtherCase(wiki: WikiRoot, id: string): void {
  const wikiDir = getWikiDir(wiki);
  const names = [wikiDir, join(wikiDir, ARCHIVE_DIR)]
    .filter(dir => existsSync(dir))
    .flatMap(dir => readdirSync(dir).filter(name => isPageFilename(name)));
  if (names.includes(id)) return;
  const onDisk = names.find(name => name.toLowerCase() === id.toLowerCase());
  if (onDisk !== undefined) throw new PurgeNameError(`no entry ${id}: the entry is named ${onDisk} on disk, so give that name`);
}

/**
 * Runs the items of a plan, in order. Each item is checked again when it runs; an item that is already gone is skipped. An item of another
 * registered project that cannot be changed is named in `skipped` and the run goes on. An item of this project or the library that fails
 * stops the run: the result holds the error, the items already done and the items that did not run. A run that is repeated finishes the rest.
 */
export function purgeEntry(plan: PurgePlan): PurgeResult {
  const checked: PurgePlan = { ...plan, id: entryIdOf(plan.id) };
  if (checked.items.some(item => item.kind === 'page' || item.kind === 'archive')) {
    // The marker goes first: a page removed without one would come back from another device's folder without asking. An entry that only
    // its archived copy holds is marked from that copy.
    const wiki = wikiOf(checked);
    const live = readPage(wiki, checked.id) ?? readPageFile(join(getWikiDir(wiki), ARCHIVE_DIR, checked.id), checked.id);
    if (live !== null) recordDeletion(checked.scope === 'global' ? null : checked.root, pageElement(live), checked.scope);
  }
  if (checked.scope === 'project' && claimDeletionsTrackedHere(checked.root)) recordClaimDeletions(checked);
  const done: PurgeItem[] = [];
  const skipped: PurgeSkip[] = [];
  const queue = sorted(checked.items);
  for (const [index, item] of queue.entries()) {
    const other = otherRootOf(checked, item);
    try {
      if (applyItem(checked, item)) done.push(item);
    } catch (error) {
      if (other === null) return { done, remaining: queue.slice(index), skipped, error: errorMessage(error) };
      skipped.push({ kind: 'failed', path: other, reason: errorMessage(error) });
    }
  }
  return { done, remaining: scan(checked).items, skipped };
}

/**
 * Marks the deletion of each claim the plan removes, before its file goes, as a page is marked. A claim whose record cannot be read is not in the
 * bundle either, so nothing is marked for it.
 */
function recordClaimDeletions(plan: PurgePlan): void {
  for (const item of plan.items) {
    if (item.kind !== 'claim') continue;
    const claim = readClaim(plan.root, basename(item.path, '.md'));
    if (claim !== null) recordClaimDeletion(plan.root, claim);
  }
}

/** The .omc folder of another registered project that holds the item, or null when this project or the library holds it. */
function otherRootOf(plan: PurgePlan, item: PurgeItem): string | null {
  return plan.otherStateRoots.find(root => insideFolder(item.path, join(root))) ?? null;
}

/** The entry id, checked: a page file name that is neither reserved nor a path. Throws PurgeError otherwise. */
export function entryIdOf(id: string): string {
  const reserved = RESERVED_NAMES.has(id.toLowerCase());
  if (!isPageFilename(id) || reserved || basename(id) !== id || id.includes('\\') || unsafePageFilename(id)) {
    throw new PurgeError(`not an entry id: ${id}`);
  }
  return id;
}

function sorted(items: readonly PurgeItem[]): PurgeItem[] {
  return [...items].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

function stemOf(id: string): string {
  return id.slice(0, -'.md'.length);
}

/** The wiki an entry is in: the wiki of the project, or the global library. */
function wikiOf(target: PurgeTarget): WikiRoot {
  return target.scope === 'global' ? globalWikiOf(target.root) : target.root;
}

/** The folders the memory of an entry lies in. An item outside all of them is refused. */
function foldersOf(target: PurgeTarget): string[] {
  const own = target.stateRoot === null ? [] : [target.stateRoot, join(target.root, OMC_DIR)];
  return [...own, ...target.otherStateRoots, dirname(globalWikiDir())];
}

/**
 * The .omc folders of the other registered projects whose checkouts exist: their state may hold a global entry. A checkout that is not
 * on disk is named in unavailable; a checkout whose location cannot be read is named in skipped, so one broken project does not stop the
 * purge of the rest. Projects OMC does not know are not in the registry and are not read at all.
 */
function otherStateRootsOf(stateRoot: string | null): { roots: string[]; unavailable: string[]; skipped: PurgeSkip[] } {
  const own = stateRoot === null ? null : realpathOrNull(stateRoot);
  const seen = new Set<string>(own === null ? [] : [own]);
  const roots: string[] = [];
  const unavailable: string[] = [];
  const skipped: PurgeSkip[] = [];
  for (const project of listProjects()) {
    for (const checkout of project.paths) {
      if (!existsSync(checkout.path)) {
        unavailable.push(checkout.path);
        continue;
      }
      let other: string;
      try {
        other = memoryStateRoot(checkout.path);
      } catch (error) {
        skipped.push({ kind: 'project', path: checkout.path, reason: errorMessage(error) });
        continue;
      }
      const real = realpathOrNull(other);
      if (real === null || seen.has(real)) continue;
      seen.add(real);
      roots.push(other);
    }
  }
  return { roots, unavailable, skipped };
}

/** Ids of the claims of a project entry. A global entry has no claims of its own. */
function claimIdsOf(target: PurgeTarget): string[] {
  return target.scope === 'project' ? ownClaimIds(target.root, target.id) : [];
}

/** The public ids the recall state gives the entry: its own and, for a project entry, its claims. */
function recallKeysOf(target: PurgeTarget, claimIds: readonly string[]): Set<string> {
  const stem = stemOf(target.id);
  return target.scope === 'global' ? new Set([`global:${stem}`]) : recallIds(stem, claimIds);
}

/** The sync key of the entry as the conflict copies name it: the project key, or the global one with its prefix. */
function conflictKeyOf(target: PurgeTarget): string {
  return `${target.scope === 'global' ? 'global:' : ''}wiki:${stemOf(target.id)}`;
}

/**
 * The items the entry has now, and the places whose memory could not be read. A failure in this project or in the library stops the
 * scan; a failure in another project, or in the team folder, is named and its memory left out.
 */
function scan(target: PurgeTarget): { items: PurgeItem[]; skipped: PurgeSkip[] } {
  const folders = realFoldersOf(foldersOf(target));
  const claimIds = claimIdsOf(target);
  const keys = recallKeysOf(target, claimIds);
  const conflictKeys = [conflictKeyOf(target), ...claimConflictKeysOf(target, claimIds)];
  const items = entryItems(target, folders, claimIds);
  const skipped: PurgeSkip[] = [];
  if (target.scope === 'project') {
    const teamCopies = teamCopyItems(target);
    items.push(...teamCopies.items);
    skipped.push(...teamCopies.skipped);
  }
  if (target.stateRoot !== null) items.push(...stateItems(target.stateRoot, folders, keys, conflictKeys));
  for (const stateRoot of target.otherStateRoots) {
    try {
      items.push(...stateItems(stateRoot, folders, keys, conflictKeys));
    } catch (error) {
      skipped.push({ kind: 'project', path: stateRoot, reason: errorMessage(error) });
    }
  }
  if (target.scope === 'global') {
    items.push(...libraryIndexItems(folders));
    items.push(...recallItems(dirname(globalWikiDir()), folders, keys));
  }
  if (hasApproval(target)) items.push({ kind: 'approval', path: approvalStorePath() });
  return { items: sorted(items), skipped };
}

/** The items in the wiki of the entry, and in the team folder and publish queue of a project entry. */
function entryItems(target: PurgeTarget, folders: readonly string[], claimIds: readonly string[]): PurgeItem[] {
  const id = target.id;
  const wikiDir = getWikiDir(wikiOf(target));
  const found: PurgeItem[] = [];

  if (target.scope === 'project') {
    const claimsDir = join(wikiDir, CLAIMS_DIR);
    if (presentInside(folders, claimsDir)) {
      // Checked before the claims are read, so a link inside the folder is refused before anything is followed.
      for (const name of readdirSync(claimsDir)) presentInside(folders, join(claimsDir, name));
    }
    for (const claimId of claimIds) {
      const path = join(claimsDir, `${claimId}.md`);
      if (presentInside(folders, path)) found.push({ kind: 'claim', path });
    }
  }

  const receiptsDir = join(wikiDir, RECEIPTS_DIR);
  if (presentInside(folders, receiptsDir)) {
    const needles = [id, ...claimIds];
    for (const name of readdirSync(receiptsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const path = join(receiptsDir, name);
      if (presentInside(folders, path) && mentions(readFileSync(path, 'utf-8'), needles)) found.push({ kind: 'receipt', path });
    }
  }

  const logPath = join(wikiDir, LOG_FILE);
  if (presentInside(folders, logPath)) {
    const text = readFileSync(logPath, 'utf-8');
    if (scrubLog(text, id) !== text) found.push({ kind: 'log', path: logPath });
  }

  const page = join(wikiDir, id);
  if (presentInside(folders, page)) found.push({ kind: 'page', path: page });
  found.push(...predecessorsOf(target, folders));
  const archived = join(wikiDir, ARCHIVE_DIR, id);
  if (presentInside(folders, archived)) found.push({ kind: 'archive', path: archived });
  const history = historyDirFor(wikiDir, id);
  if (presentInside(folders, history)) found.push({ kind: 'history', path: history });

  const indexPath = join(wikiDir, INDEX_FILE);
  if (presentInside(folders, indexPath) && readFileSync(indexPath, 'utf-8').includes(`](${id})`)) {
    found.push({ kind: 'index', path: indexPath });
  }

  if (target.scope === 'project') {
    const queueDir = publishQueueDir(target.root);
    if (presentInside(folders, queueDir)) {
      for (const name of listPublishQueue(target.root)) {
        const path = join(queueDir, name);
        if (!presentInside(folders, path)) continue;
        const queued = readPublishEntry(queueDir, name);
        if (queued !== null && queued.project === target.root && queued.key === id) found.push({ kind: 'publish', path });
      }
    }
  }
  return found;
}

/**
 * The pages whose superseded_by names the entry. They stay superseded: the field that names the removed replacement is dropped.
 * A link page is not followed, so it is left alone.
 */
function predecessorsOf(target: PurgeTarget, folders: readonly string[]): PurgeItem[] {
  const wiki = wikiOf(target);
  const wikiDir = getWikiDir(wiki);
  const found: PurgeItem[] = [];
  for (const name of listPages(wiki)) {
    const path = join(wikiDir, name);
    if (name === target.id || !existsSync(path) || lstatSync(path).isSymbolicLink()) continue;
    if (!presentInside(folders, path)) continue;
    if (readPage(wiki, name)?.frontmatter.superseded_by === target.id) found.push({ kind: 'predecessor', path });
  }
  return found;
}

/**
 * The stems a team copy of the entry can be recognised by when there is no key file: its id, and the slug of its title. team.ts names
 * a copy after the title as masked at share, so a copy whose title had a masked part is not recognised this way.
 */
function copyStemsOf(target: PurgeTarget): string[] {
  const title = readPage(wikiOf(target), target.id)?.frontmatter.title;
  return title === undefined ? [stemOf(target.id)] : [stemOf(target.id), titleToSlug(title).replace(/\.md$/, '')];
}

/**
 * True when a team file with this tag has the name of a copy of the entry: the entry's id as the whole name (the format before copies
 * carried their title), or its id or title slug followed by the first eight characters of the tag.
 */
function isCopyNameOf(name: string, tag: string, id: string, stems: readonly string[]): boolean {
  return name === id || stems.some(stem => name === `${stem}-${tag.slice(0, 8)}.md`);
}

/**
 * The team copies of a project entry: every team file of the shared folder that carries the entry's tag for a key of this memory, under
 * any name. The tag comes from the id and the keys, so the copies are found with or without the page and its archived copy.
 * A link in the shared folder, or a folder or key file that cannot be read, is named in skipped as unreadable, and the rest of the purge
 * goes on. Without a key file a tagged file cannot be matched by its tag: it is named in skipped as a copy without a key only when its
 * name is a copy name of the entry (isCopyNameOf), so a copy of another entry stays unnamed. A file that cannot be read is named as
 * unreadable, since its tag is not known.
 */
function teamCopyItems(target: PurgeTarget): { items: PurgeItem[]; skipped: PurgeSkip[] } {
  const folder = teamSharedFolderOf(target.root);
  try {
    const items = teamCopiesOfEntry(target.root, target.id).map((copy): PurgeItem => ({ kind: 'shared', path: copy.path }));
    const skipped: PurgeSkip[] = [];
    if (existsSync(folder)) {
      const keys = readTeamKeys(target.root);
      const stems = keys.length === 0 ? copyStemsOf(target) : [];
      for (const name of readdirSync(folder).sort()) {
        if (!isPageFilename(name)) continue;
        const path = join(folder, name);
        let text: string;
        try {
          text = readFileSync(path, 'utf-8');
        } catch (error) {
          skipped.push({ kind: 'unreadable', path, reason: errorMessage(error) });
          continue;
        }
        const tag = teamTagIn(text);
        if (keys.length === 0 && tag !== null && isCopyNameOf(name, tag, target.id, stems)) {
          skipped.push({ kind: 'without-keys', path, reason: 'no team key file, so this copy cannot be matched to an entry' });
        }
      }
    }
    return { items, skipped };
  } catch (error) {
    return { items: [], skipped: [{ kind: 'unreadable', path: folder, reason: errorMessage(error) }] };
  }
}

/** The sync keys of the conflict copies of the claims: a claim is `claim:claim-<id>`. Only when a claim deletion is tracked here (claimDeletionsTrackedHere). */
function claimConflictKeysOf(target: PurgeTarget, claimIds: readonly string[]): string[] {
  return target.scope === 'project' && claimDeletionsTrackedHere(target.root) ? claimIds.map(claimId => `claim:claim-${claimId}`) : [];
}

/** The items of one .omc folder: recall state, pending recall handles, conflict copies of the given keys and the search index. */
function stateItems(stateRoot: string, folders: readonly string[], keys: ReadonlySet<string>, conflictKeys: readonly string[]): PurgeItem[] {
  const found: PurgeItem[] = recallItems(stateRoot, folders, keys);

  const conflictsDir = join(stateRoot, 'state', 'memory-sync', 'conflicts');
  const tails = conflictKeys.flatMap(key => conflictTails(key));
  if (presentInside(folders, conflictsDir)) {
    for (const name of readdirSync(conflictsDir).sort()) {
      if (!tails.some(tail => name.endsWith(`-${tail}`))) continue;
      const path = join(conflictsDir, name);
      if (presentInside(folders, path)) found.push({ kind: 'conflict', path });
    }
  }

  const indexDir = join(stateRoot, 'state', 'index');
  if (presentInside(folders, indexDir)) {
    for (const name of readdirSync(indexDir).sort()) {
      if (!name.startsWith('memory.db') || name.endsWith('.lock')) continue;
      const path = join(indexDir, name);
      if (presentInside(folders, path)) found.push({ kind: 'index-db', path });
    }
  }
  return found;
}

/**
 * The recall state of one folder that holds a `state` folder: the legacy file, the file of each session, and the pending handles of the
 * async recall in state/recall. A file that names the entry or its claims is an item. The library keeps its recall state the same way,
 * so a library entry leaves it too, and so does an entry of the home directory.
 */
function recallItems(root: string, folders: readonly string[], keys: ReadonlySet<string>): PurgeItem[] {
  const found: PurgeItem[] = [];
  const sessionsDir = join(root, 'state', 'sessions');
  const recallFiles = [join(root, 'state', 'memory-recall.json')];
  if (presentInside(folders, sessionsDir)) {
    for (const name of readdirSync(sessionsDir).sort()) recallFiles.push(join(sessionsDir, name, 'memory-recall.json'));
  }
  for (const path of recallFiles) {
    if (presentInside(folders, path) && scrubRecall(readFileSync(path, 'utf-8'), keys) !== null) found.push({ kind: 'recall', path });
  }

  const handlesDir = join(root, 'state', 'recall');
  if (presentInside(folders, handlesDir)) {
    for (const name of readdirSync(handlesDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const path = join(handlesDir, name);
      if (presentInside(folders, path) && scrubHandle(readFileSync(path, 'utf-8'), keys) !== null) {
        found.push({ kind: 'recall-handle', path });
      }
    }
  }
  return found;
}

/** The search index files of the global library: a global entry is in the library's index, which is removed whole. */
function libraryIndexItems(folders: readonly string[]): PurgeItem[] {
  const indexDir = globalIndexDir();
  const found: PurgeItem[] = [];
  if (!presentInside(folders, indexDir)) return found;
  for (const name of readdirSync(indexDir).sort()) {
    if (!name.startsWith('memory.db') || name.endsWith('.lock')) continue;
    const path = join(indexDir, name);
    if (presentInside(folders, path)) found.push({ kind: 'index-db', path });
  }
  return found;
}

/** Runs one item. True when it changed something. Wiki items run under the wiki lock. */
function applyItem(plan: PurgePlan, item: PurgeItem): boolean {
  if (item.kind === 'approval') {
    return plan.scope === 'global' ? revokeGlobalApproval(plan.id) : revokeApproval(plan.root, plan.id);
  }
  if (!presentInside(realFoldersOf(foldersOf(plan)), item.path)) return false;
  if (WIKI_KINDS.has(item.kind)) {
    const wiki = wikiOf(plan);
    return withWikiLock(wiki, () => applyWikiItem(wiki, plan.id, item));
  }
  if (item.kind === 'recall' || item.kind === 'recall-handle') {
    const keys = recallKeysOf(plan, claimIdsOf(plan));
    const text = readFileSync(item.path, 'utf-8');
    const next = item.kind === 'recall' ? scrubRecall(text, keys) : scrubHandle(text, keys);
    if (next === null) return false;
    atomicWriteFileSync(item.path, next);
    return true;
  }
  unlinkSync(item.path);
  return true;
}

function applyWikiItem(wiki: WikiRoot, id: string, item: PurgeItem): boolean {
  switch (item.kind) {
    case 'history':
      removeAllHistoryUnsafe(getWikiDir(wiki), id);
      return true;
    case 'index':
      updateIndexUnsafe(wiki);
      return true;
    case 'predecessor':
      return dropSupersededBy(wiki, id, item.path);
    case 'shared':
      // Removed only while it still carries the entry's tag: a file another person put at the same path after the plan stays.
      if (typeof wiki !== 'string' || !teamCopiesOfEntry(wiki, id).some(copy => copy.path === item.path)) return false;
      unlinkSync(item.path);
      return true;
    case 'log': {
      const text = readFileSync(item.path, 'utf-8');
      const next = scrubLog(text, id);
      if (next === text) return false;
      atomicWriteFileSync(item.path, next);
      return true;
    }
    default:
      unlinkSync(item.path);
      return true;
  }
}

/**
 * Drops the superseded_by that names the removed replacement. The page stays superseded: no decision applies to it now. The page keeps
 * its updated time, since dropping a link is not a change to its text. The page is written without a history version: the version it
 * would keep still names the removed replacement.
 */
function dropSupersededBy(wiki: WikiRoot, id: string, path: string): boolean {
  const page = readPage(wiki, basename(path));
  if (page === null || page.frontmatter.superseded_by !== id) return false;
  const frontmatter = { ...page.frontmatter };
  delete frontmatter.superseded_by;
  atomicWriteFileSync(path, serializePage({ ...page, frontmatter }));
  return true;
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** The folders that exist, by their real paths. */
function realFoldersOf(folders: readonly string[]): string[] {
  const real: string[] = [];
  for (const folder of folders) {
    const path = realpathOrNull(folder);
    if (path !== null) real.push(path);
  }
  return real;
}

function insideFolder(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder + sep);
}

/**
 * True for a path that exists inside one of the folders, given by their real paths. A link is refused, and so is a path whose
 * folder is reached through a link outside the folders. A missing path is false.
 */
function presentInside(folders: readonly string[], path: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) throw new PurgeError(`refusing to follow a link: ${path}`);
  const parent = realpathSync.native(dirname(path));
  if (!folders.some(folder => insideFolder(parent, folder))) throw new PurgeError(`outside the memory of this project: ${path}`);
  return true;
}

/** Ids of the claims whose subject, from or to names the entry. */
function ownClaimIds(root: string, id: string): string[] {
  return listClaims(root)
    .filter(claim => CLAIM_LINK_FIELDS.some(field => claim.frontmatter[field] === id))
    .map(claim => claim.frontmatter.id);
}

/** The public ids the recall state gives the entry and its claims. */
function recallIds(stem: string, claimIds: readonly string[]): Set<string> {
  return new Set([`wiki:${stem}`, ...claimIds.map(claimId => `claim:${claimId}`)]);
}

/** The end of a conflict copy name for this key, from the side on: the part that does not depend on stamp or device. */
function conflictTails(key: string): string[] {
  return (['local', 'incoming'] as const).map(side => {
    const probe = copyName('stamp', 'device', side, key);
    return probe.slice(probe.indexOf(`-${side}-`) + 1);
  });
}

/** True when a receipt names one of the needles: as a string value in its JSON, or as text when it does not parse. */
function mentions(text: string, needles: readonly string[]): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return needles.some(needle => text.includes(needle));
  }
  return holds(parsed, needles);
}

function holds(value: unknown, needles: readonly string[]): boolean {
  if (typeof value === 'string') return needles.includes(value);
  if (Array.isArray(value)) return (value as unknown[]).some(item => holds(item, needles));
  if (isRecord(value)) return Object.values(value).some(item => holds(item, needles));
  return false;
}

/** The log without the blocks that name the entry under Pages; a block that names other pages keeps them. */
export function scrubLog(text: string, id: string): string {
  const kept: string[] = [];
  for (const block of text.split(/^(?=## \[)/m)) {
    const pages = /^- \*\*Pages:\*\* (.*)$/m.exec(block)?.[1]?.split(', ');
    if (pages === undefined || !pages.includes(id)) {
      kept.push(block);
      continue;
    }
    const rest = pages.filter(page => page !== id);
    if (rest.length > 0) kept.push(block.replace(/^- \*\*Pages:\*\* .*$/m, `- **Pages:** ${rest.join(', ')}`));
  }
  return kept.join('');
}

/** The recall state text without the entries under these public ids, or null when it holds none or does not parse. */
function scrubRecall(text: string, ids: ReadonlySet<string>): string | null {
  let state: unknown;
  try {
    state = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(state)) return null;
  let changed = false;
  for (const name of RECALL_MAPS) {
    const map = state[name];
    if (!isRecord(map)) continue;
    for (const key of Object.keys(map)) {
      if (!ids.has(key)) continue;
      delete map[key];
      changed = true;
    }
  }
  return changed ? JSON.stringify(state) : null;
}

/** The recall handle text without the items that name these public ids, or null when it holds none or does not parse. */
function scrubHandle(text: string, ids: ReadonlySet<string>): string | null {
  let handle: unknown;
  try {
    handle = JSON.parse(text) as unknown;
  } catch {
    return null;
  }
  if (!isRecord(handle) || !Array.isArray(handle.items)) return null;
  const items = handle.items as unknown[];
  const kept = items.filter(item => !namesAnyOf(item, ids));
  if (kept.length === items.length) return null;
  return JSON.stringify({ ...handle, items: kept });
}

function namesAnyOf(item: unknown, ids: ReadonlySet<string>): boolean {
  if (!isRecord(item)) return false;
  const id = item.id;
  return typeof id === 'string' && ids.has(id);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The length of a copy key: the first characters of the hash of the row's path, place and text. */
const COPY_KEY_LENGTH = 12;

/**
 * A row of another store that holds a copy of an entry, and that a removal can change: a line of a plain text file, or a row of an
 * SQLite database. `text` is the text the search read: a line without its line break and without a carriage return, or the value of
 * the column. A row whose place or text has changed since the list was shown is not removed.
 */
export type CopyRow =
  | { kind: 'line'; line: number; text: string }
  | { kind: 'row'; table: string; rowid: number; column: string; text: string };

/** A row chosen from the list, with the store and the file or database it is in. */
export interface CopyRowChoice {
  storeId: string;
  path: string;
  row: CopyRow;
}

/** A chosen row that was not removed, with the reason. */
export interface CopyRowRefusal extends CopyRowChoice {
  reason: string;
}

export interface CopyRowRemoval {
  /** The rows removed */
  done: CopyRowChoice[];
  /** The rows that were not removed, each with its reason; the rest of the rows ran */
  refused: CopyRowRefusal[];
}

type LineChoice = CopyRowChoice & { row: Extract<CopyRow, { kind: 'line' }> };
type DatabaseChoice = CopyRowChoice & { row: Extract<CopyRow, { kind: 'row' }> };

/** The key a list shows for a row. It is made of the path, the place and the text, so a row that has changed has another key. */
export function copyRowKey(path: string, row: CopyRow): string {
  const place = row.kind === 'line' ? `line ${row.line}` : `row ${row.table} ${row.rowid} ${row.column}`;
  return sha256Hex(`${path}\0${place}\0${row.text}`).slice(0, COPY_KEY_LENGTH);
}

/**
 * Removes the chosen rows of other stores. Each row is checked again before it changes: its line or database row must still hold the
 * text the list showed, a file with a lock beside it is not changed, a link is never followed, and a JSON file is never edited line by
 * line. A database is in use when another connection holds its write lock, which SQLite decides; its -wal and -shm files do not count,
 * since a connection that only reads leaves them behind. A file is written once for all its chosen lines; a database row is deleted by its
 * rowid, all the chosen rows of a database in one transaction. A row that fails a check is refused with its reason, and the rest goes on.
 */
export function removeCopyRows(choices: readonly CopyRowChoice[]): CopyRowRemoval {
  const removal: CopyRowRemoval = { done: [], refused: [] };
  const lines = choices.filter((choice): choice is LineChoice => choice.row.kind === 'line');
  const rows = choices.filter((choice): choice is DatabaseChoice => choice.row.kind === 'row');
  for (const group of groupByPath(lines)) {
    try {
      const outcome = removeLines(group);
      removal.done.push(...outcome.done);
      removal.refused.push(...outcome.refused);
    } catch (error) {
      removal.refused.push(...group.map(choice => ({ ...choice, reason: errorMessage(error) })));
    }
  }
  for (const group of groupByPath(rows)) {
    try {
      const outcome = removeDatabaseRows(group);
      removal.done.push(...outcome.done);
      removal.refused.push(...outcome.refused);
    } catch (error) {
      removal.refused.push(...group.map(choice => ({ ...choice, reason: errorMessage(error) })));
    }
  }
  return removal;
}

function groupByPath<T extends CopyRowChoice>(choices: readonly T[]): T[][] {
  const groups = new Map<string, T[]>();
  for (const choice of choices) {
    const group = groups.get(choice.path);
    if (group === undefined) groups.set(choice.path, [choice]);
    else group.push(choice);
  }
  return [...groups.values()];
}

/** Why a file must not change now: a lock beside it. Null when free. */
function lockedReason(path: string): string | null {
  return existsSync(lockPathFor(path)) ? 'in use: a running process holds a lock beside this file' : null;
}

/** The reason a database row is not removed when another connection holds the database's write lock. */
const DATABASE_IN_USE = 'in use: a running process has this database open';

/** How long a write lock is waited for before the database counts as in use: a writer holds it for a short time only. */
const DATABASE_BUSY_MS = 200;

/** True when SQLite refused a lock because another connection holds it. */
function isBusyError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === 'SQLITE_BUSY' || /database is locked/i.test(errorMessage(error));
}

/** Throws when the path is missing or a link: such a path is not changed. */
function checkedPlainPath(path: string): void {
  if (!existsSync(path)) throw new PurgeError(`the file is gone: ${path}`);
  if (lstatSync(path).isSymbolicLink()) throw new PurgeError(`refusing to follow a link: ${path}`);
}

function removeLines(choices: readonly LineChoice[]): CopyRowRemoval {
  const [head] = choices;
  if (head === undefined) return { done: [], refused: [] };
  const path = head.path;
  const done: CopyRowChoice[] = [];
  const refused: CopyRowRefusal[] = [];
  const refuseAll = (reason: string): CopyRowRemoval => ({ done, refused: choices.map(choice => ({ ...choice, reason })) });
  checkedPlainPath(path);
  const busy = lockedReason(path);
  if (busy !== null) return refuseAll(busy);
  if (/\.json$/i.test(path)) return refuseAll('a JSON file is not edited line by line');
  const text = readFileSync(path, 'utf-8');
  const lines = text.split('\n');
  const drop = new Set<number>();
  for (const choice of choices) {
    const index = choice.row.line - 1;
    const current = lines[index];
    if (current !== undefined && current.replace(/\r$/, '') === choice.row.text) {
      drop.add(index);
      done.push(choice);
    } else {
      refused.push({ ...choice, reason: 'the line changed since the list was shown, or is gone' });
    }
  }
  if (drop.size > 0) atomicWriteFileSync(path, lines.filter((_, index) => !drop.has(index)).join('\n'));
  return { done, refused };
}

/** Opens a database to change it, or null when another connection holds its write lock. */
function openForWrite(path: string): FtsDatabase | null {
  try {
    return openFtsDatabase(path);
  } catch (error) {
    if (isBusyError(error)) return null;
    throw error;
  }
}

/**
 * Deletes the chosen rows in one write transaction. The transaction takes the write lock at its start: when another connection holds it,
 * every chosen row is refused as in use. Closing the connection without a commit rolls back the rows, so a failed commit removes none.
 */
function removeDatabaseRows(choices: readonly DatabaseChoice[]): CopyRowRemoval {
  const [head] = choices;
  if (head === undefined) return { done: [], refused: [] };
  const path = head.path;
  checkedPlainPath(path);
  const busy = lockedReason(path);
  if (busy !== null) return { done: [], refused: choices.map(choice => ({ ...choice, reason: busy })) };
  const inUse = (): CopyRowRemoval => ({ done: [], refused: choices.map(choice => ({ ...choice, reason: DATABASE_IN_USE })) });
  const handle = openForWrite(path);
  if (handle === null) return inUse();
  try {
    handle.db.pragma(`busy_timeout = ${DATABASE_BUSY_MS}`);
    try {
      handle.db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (isBusyError(error)) return inUse();
      throw error;
    }
    const done: CopyRowChoice[] = [];
    const refused: CopyRowRefusal[] = [];
    for (const choice of choices) {
      const { table, rowid, column, text } = choice.row;
      try {
        const cell = handle.db
          .prepare(`SELECT ${quoteIdent(column)} AS value FROM ${quoteIdent(table)} WHERE rowid = ?`)
          .get(rowid) as { value: unknown } | undefined;
        if (cell === undefined || String(cell.value) !== text) {
          refused.push({ ...choice, reason: 'the row changed since the list was shown, or is gone' });
          continue;
        }
        handle.db.prepare(`DELETE FROM ${quoteIdent(table)} WHERE rowid = ?`).run(rowid);
        done.push(choice);
      } catch (error) {
        refused.push({ ...choice, reason: errorMessage(error) });
      }
    }
    handle.db.exec('COMMIT');
    return { done, refused };
  } finally {
    handle.close();
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** True when the approval store holds an approval of the entry under this storage key. */
function hasApprovalUnder(storageKey: string, id: string): boolean {
  const file = approvalStorePath();
  if (!existsSync(file)) return false;
  const store = JSON.parse(readFileSync(file, 'utf-8')) as { approvals?: Array<{ storageKey?: unknown; entryId?: unknown }> };
  return (store.approvals ?? []).some(approval => approval.storageKey === storageKey && approval.entryId === id);
}

/** True when the entry has an approval in its own scope: this project's for a project entry, the library's for a global one. */
function hasApproval(target: PurgeTarget): boolean {
  if (target.scope === 'global') return hasApprovalUnder(GLOBAL_STORAGE_KEY, target.id);
  const project = resolveProject(target.root);
  return project !== null && hasApprovalUnder(projectStorageKey(project), target.id);
}
