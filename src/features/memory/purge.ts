/**
 * Purge of one memory entry: every place OMC keeps its text, found from the entry id.
 *
 * planPurge only reads and returns the list of items. purgeEntry runs the items in a fixed order, each one again checked
 * when it runs, and returns what is still left. A run that stops half way leaves a state that planPurge reads again: every
 * item is found from the entry id and the files themselves, so the next run finishes the purge.
 *
 * Locations, relative to the .omc directory of the project (memoryStateRoot):
 *   wiki/<id>                       the entry
 *   wiki/archive/<id>               the entry after a merge archived it
 *   wiki/.history/<slug>/           every stored version, archived ones included
 *   wiki/.receipts/*.json           operation receipts that name the entry or one of its claims
 *   wiki/claims/<id>.md             claims whose subject, from or to is the entry
 *   wiki/log.md                     log blocks that name the entry under Pages
 *   wiki/index.md                   regenerated once the entry is gone
 *   state/memory-sync/conflicts/    conflict copies of the entry
 *   state/memory-publish/queue/      queued copies of the entry body, while publishing is on
 *   state/memory-recall.json        recall state: injected previews (legacy file)
 *   state/sessions/<id>/memory-recall.json   recall state per session
 *   state/index/memory.db*          the search index, removed whole and built again on the next search
 *   approvals (global store)        the approval of the entry for this project
 *
 * Links are never followed: a link on any of these paths refuses the purge. Nothing outside the memory of the project is
 * removed, except this project's approval in the global store.
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, type Stats, unlinkSync } from 'fs';
import { basename, dirname, join, sep } from 'path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { copyName } from '../memory-bundle/import.js';
import { listClaims } from '../../hooks/wiki/claims.js';
import { historyDirFor, removeAllHistoryUnsafe, unsafePageFilename } from '../../hooks/wiki/history.js';
import { RECEIPTS_DIR } from '../../hooks/wiki/lifecycle.js';
import { getWikiDir, isPageFilename, updateIndexUnsafe, withWikiLock } from '../../hooks/wiki/storage.js';
import { memoryStateRoot, resolveMemoryLocation } from '../../lib/memory-location.js';
import { approvalStorePath, revokeApproval } from './approvals.js';
import { listPublishQueue, publishQueueDir, readPublishEntry } from '../memory-publish/queue.js';
import { projectStorageKey, resolveProject } from './projects.js';

/** Thrown when a purge is refused: a bad id, a link on the way, or a project that cannot be placed. Nothing is removed. */
export class PurgeError extends Error {}

export type PurgeKind =
  | 'receipt'
  | 'claim'
  | 'recall'
  | 'conflict'
  | 'publish'
  | 'log'
  | 'page'
  | 'archive'
  | 'history'
  | 'index'
  | 'index-db'
  | 'approval';

export interface PurgeItem {
  kind: PurgeKind;
  /** The file or directory the item changes; for an approval, the global store that holds it */
  path: string;
}

export interface PurgePlan {
  /** Project root: where the wiki of the entry lives */
  root: string;
  /** The .omc directory that holds the memory of the project */
  stateRoot: string;
  /** Entry id: the file name of the page */
  id: string;
  items: PurgeItem[];
}

export interface PurgeResult {
  /** Items the run changed, in the order it ran them */
  done: PurgeItem[];
  /** Items that still hold the entry. Empty when the purge is complete. */
  remaining: PurgeItem[];
}

/**
 * The order the items run in. Receipts and the recall state name claims by id, so they go before the claims; the claims
 * go last, once nothing else needs their ids.
 */
const ORDER: readonly PurgeKind[] = [
  'receipt',
  'recall',
  'conflict',
  'publish',
  'log',
  'page',
  'archive',
  'history',
  'index',
  'claim',
  'index-db',
  'approval',
];
const WIKI_KINDS: ReadonlySet<PurgeKind> = new Set<PurgeKind>(['receipt', 'claim', 'log', 'page', 'archive', 'history', 'index']);

const LOG_FILE = 'log.md';
const INDEX_FILE = 'index.md';
const ARCHIVE_DIR = 'archive';
const CLAIMS_DIR = 'claims';
const RESERVED_NAMES = new Set(['index.md', 'log.md', 'environment.md', 'schema.md']);
const CLAIM_LINK_FIELDS = ['subject', 'from', 'to'] as const;
const RECALL_MAPS = ['injected', 'freeInjected', 'pointed', 'seen'] as const;

/** Plans the purge of an entry. Reads only: nothing is created, changed or removed. */
export function planPurge(project: string, id: string): PurgePlan {
  const entry = entryIdOf(id);
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new PurgeError(location.reason);
  const root = location.projectRoot;
  const stateRoot = memoryStateRoot(root);
  return { root, stateRoot, id: entry, items: scan(root, stateRoot, entry) };
}

/** Runs the items of a plan, in order. Each item is checked again when it runs; an item that is already gone is skipped. */
export function purgeEntry(plan: PurgePlan): PurgeResult {
  const id = entryIdOf(plan.id);
  const base = existsSync(plan.stateRoot) ? realpathSync.native(plan.stateRoot) : null;
  const done: PurgeItem[] = [];
  for (const item of sorted(plan.items)) {
    if (applyItem(plan.root, base, id, item)) done.push(item);
  }
  return { done, remaining: scan(plan.root, plan.stateRoot, id) };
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

function scan(root: string, stateRoot: string, id: string): PurgeItem[] {
  const items: PurgeItem[] = [];
  const base = existsSync(stateRoot) ? realpathSync.native(stateRoot) : null;
  if (base !== null) items.push(...stateItems(root, stateRoot, base, id));
  if (hasApproval(root, id)) items.push({ kind: 'approval', path: approvalStorePath() });
  return sorted(items);
}

function stateItems(root: string, stateRoot: string, base: string, id: string): PurgeItem[] {
  const wikiDir = getWikiDir(root);
  const stem = id.slice(0, -'.md'.length);
  const claimIds = ownClaimIds(root, id);
  const receiptNeedles = [id, ...claimIds];
  const recallKeys = recallIds(stem, claimIds);
  const found: PurgeItem[] = [];

  const claimsDir = join(wikiDir, CLAIMS_DIR);
  if (presentInside(base, claimsDir)) {
    // Checked before the claims are read, so a link inside the folder is refused before anything is followed.
    for (const name of readdirSync(claimsDir)) presentInside(base, join(claimsDir, name));
  }
  for (const claimId of claimIds) {
    const path = join(claimsDir, `${claimId}.md`);
    if (presentInside(base, path)) found.push({ kind: 'claim', path });
  }

  const receiptsDir = join(wikiDir, RECEIPTS_DIR);
  if (presentInside(base, receiptsDir)) {
    for (const name of readdirSync(receiptsDir).sort()) {
      if (!name.endsWith('.json')) continue;
      const path = join(receiptsDir, name);
      if (presentInside(base, path) && mentions(readFileSync(path, 'utf-8'), receiptNeedles)) found.push({ kind: 'receipt', path });
    }
  }

  const sessionsDir = join(stateRoot, 'state', 'sessions');
  const recallFiles = [join(stateRoot, 'state', 'memory-recall.json')];
  if (presentInside(base, sessionsDir)) {
    for (const name of readdirSync(sessionsDir).sort()) recallFiles.push(join(sessionsDir, name, 'memory-recall.json'));
  }
  for (const path of recallFiles) {
    if (presentInside(base, path) && scrubRecall(readFileSync(path, 'utf-8'), recallKeys) !== null) found.push({ kind: 'recall', path });
  }

  const conflictsDir = join(stateRoot, 'state', 'memory-sync', 'conflicts');
  const tails = conflictTails(`wiki:${stem}`);
  if (presentInside(base, conflictsDir)) {
    for (const name of readdirSync(conflictsDir).sort()) {
      if (!tails.some(tail => name.endsWith(`-${tail}`))) continue;
      const path = join(conflictsDir, name);
      if (presentInside(base, path)) found.push({ kind: 'conflict', path });
    }
  }

  const queueDir = publishQueueDir(root);
  if (presentInside(base, queueDir)) {
    for (const name of listPublishQueue(root)) {
      const path = join(queueDir, name);
      if (!presentInside(base, path)) continue;
      const queued = readPublishEntry(queueDir, name);
      if (queued !== null && queued.project === root && queued.key === id) found.push({ kind: 'publish', path });
    }
  }

  const logPath = join(wikiDir, LOG_FILE);
  if (presentInside(base, logPath)) {
    const text = readFileSync(logPath, 'utf-8');
    if (scrubLog(text, id) !== text) found.push({ kind: 'log', path: logPath });
  }

  const page = join(wikiDir, id);
  if (presentInside(base, page)) found.push({ kind: 'page', path: page });
  const archived = join(wikiDir, ARCHIVE_DIR, id);
  if (presentInside(base, archived)) found.push({ kind: 'archive', path: archived });
  const history = historyDirFor(wikiDir, id);
  if (presentInside(base, history)) found.push({ kind: 'history', path: history });

  const indexPath = join(wikiDir, INDEX_FILE);
  if (presentInside(base, indexPath) && readFileSync(indexPath, 'utf-8').includes(`](${id})`)) {
    found.push({ kind: 'index', path: indexPath });
  }

  const indexDir = join(stateRoot, 'state', 'index');
  if (presentInside(base, indexDir)) {
    for (const name of readdirSync(indexDir).sort()) {
      if (!name.startsWith('memory.db')) continue;
      const path = join(indexDir, name);
      if (presentInside(base, path)) found.push({ kind: 'index-db', path });
    }
  }
  return found;
}

/** Runs one item. True when it changed something. Wiki items run under the wiki lock. */
function applyItem(root: string, base: string | null, id: string, item: PurgeItem): boolean {
  if (item.kind === 'approval') return revokeApproval(root, id);
  if (base === null || !presentInside(base, item.path)) return false;
  if (WIKI_KINDS.has(item.kind)) return withWikiLock(root, () => applyWikiItem(root, id, item));
  if (item.kind === 'recall') {
    const next = scrubRecall(readFileSync(item.path, 'utf-8'), recallIds(id.slice(0, -'.md'.length), ownClaimIds(root, id)));
    if (next === null) return false;
    atomicWriteFileSync(item.path, next);
    return true;
  }
  unlinkSync(item.path);
  return true;
}

function applyWikiItem(root: string, id: string, item: PurgeItem): boolean {
  switch (item.kind) {
    case 'history':
      removeAllHistoryUnsafe(getWikiDir(root), id);
      return true;
    case 'index':
      updateIndexUnsafe(root);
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
 * True for a path that exists inside the memory of the project. A link is refused, and so is a path whose folder is
 * reached through a link outside the memory. A missing path is false.
 */
function presentInside(base: string, path: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch {
    return false;
  }
  if (stat.isSymbolicLink()) throw new PurgeError(`refusing to follow a link: ${path}`);
  const parent = realpathSync.native(dirname(path));
  if (parent !== base && !parent.startsWith(base + sep)) throw new PurgeError(`outside the memory of this project: ${path}`);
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when this project has an approval of the entry in the global store. */
function hasApproval(root: string, id: string): boolean {
  const project = resolveProject(root);
  if (project === null) return false;
  const file = approvalStorePath();
  if (!existsSync(file)) return false;
  const store = JSON.parse(readFileSync(file, 'utf-8')) as { approvals?: Array<{ storageKey?: unknown; entryId?: unknown }> };
  const key = projectStorageKey(project);
  return (store.approvals ?? []).some(approval => approval.storageKey === key && approval.entryId === id);
}
