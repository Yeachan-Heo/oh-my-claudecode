/**
 * Not reviewed: the rules and manual notes the session start showed before consent existed. Under OMC_MEMORY=1 they keep showing,
 * marked NOT_REVIEWED_LABEL, until the owner approves them, dismisses them, or changes their text. The first OMC_MEMORY=1 start of a
 * project on this computer takes the list of its rules and notes that no approval covers. Later starts keep an entry while its item is
 * absent or unchanged, and drop it when the owner approves its text, dismisses it, or its identifier names other text. An item that is
 * not on the list, such as one written afterwards, stays hidden until it is approved. Approving or rejecting a listed item with
 * `omc memory review`, or approving one with `omc memory approve`, also takes the list when none is stored yet under OMC_MEMORY=1; without it an approval only takes the entry off a stored list, and approving an item the list
 * does not hold does not create it. The list is kept in the computer's OMC state next to the approvals, so a copy of the project on
 * another computer carries no list of its own.
 *
 * The items are the project's rules and manual notes from the project memory file, not the wiki. A memory file that exists but cannot
 * be read shows nothing and changes no list. A list that cannot be read is never overwritten, and then nothing is shown as not reviewed.
 * A list that cannot be written shows the items it already holds; without a stored list it shows the current unapproved items.
 */
import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { identifiedDirectivesOf, identifiedNotesOf, isAutomaticNote, type EligibleItem } from '../../hooks/memory-recall/candidates.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { arrayOf, isNonEmptyString, isRecord, isSha256 } from '../../lib/stored-shape.js';
import { isDirectiveActive } from '../../hooks/project-memory/directive-lifecycle.js';
import { loadProjectMemory, readableMemoryPath } from '../../hooks/project-memory/storage.js';
import { isServedByPage, type ProjectMemory } from '../../hooks/project-memory/types.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { approvableOf } from './approvable.js';
import { approvedHashesUnder } from './approvals.js';
import { projectStorageKey, registerProject, resolveProject } from './projects.js';

/**
 * What a caller has already read for the session start: the project memory, and the approvals of the project. A caller that passes it
 * makes the list read nothing more, so the start reads each file once.
 */
export interface NotReviewedReads {
  readonly memory: ProjectMemory | null;
  /** The approvals of the project; null when they cannot be read, so nothing is shown as not reviewed. */
  readonly approved: ReadonlyMap<string, string> | null;
}

/** The label an item carries where the session start shows it before consent. */
export const NOT_REVIEWED_LABEL = 'not reviewed';

/** Thrown when the list is damaged or an entry cannot be stored. The list is left unchanged. */
export class TransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransitionError';
  }
}

/** Thrown when the list file is not JSON of the list's shape. The list is left unchanged, and a caller names it as a gap instead of failing. */
export class DamagedListError extends TransitionError {
  constructor(message: string) {
    super(message);
    this.name = 'DamagedListError';
  }
}

/** One item on the list: its approvable identifier and the sha256 of the text shown when the list was taken. */
interface PendingEntry {
  readonly entryId: string;
  readonly sha256: string;
}

interface ProjectPending {
  pending: PendingEntry[];
}

interface TransitionStore {
  schemaVersion: 1;
  /** By project storage key (see projectStorageKey). A project with a key here has had its list taken. */
  projects: Record<string, ProjectPending>;
}

/** What one call sees: the items it could show, the identifiers and texts of those items, and the approvals of the project. */
interface Snapshot {
  readonly records: readonly EligibleItem[];
  /** The sha256 of the shown text of every item, by identifier. */
  readonly live: ReadonlyMap<string, string>;
  /** The sha256 each entry of the project was approved with, by identifier. */
  readonly approved: ReadonlyMap<string, string>;
  /** The identifiers of the notes a wiki page serves (isServedByPage). They stay on the list, but are not shown: the page shows them. */
  readonly served: ReadonlySet<string>;
  /** The storage key of the project; null when the project is not registered, so it has no list. */
  readonly key: string | null;
}

const STORE_FILE = 'not-reviewed.json';
const STORE_LOCK_TIMEOUT_MS = 5000;

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function pendingEntryOf(value: unknown): PendingEntry | null {
  if (!isRecord(value)) return null;
  const { entryId, sha256 } = value;
  if (!isNonEmptyString(entryId) || !isSha256(sha256)) return null;
  return { entryId, sha256 };
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function projectPendingOf(value: unknown): ProjectPending | null {
  if (!isRecord(value)) return null;
  const pending = arrayOf(value.pending, pendingEntryOf);
  return pending === null ? null : { pending };
}

// Hooks load this module from an install without node_modules, so it checks by hand instead of with zod.
function storeOf(value: unknown): TransitionStore | null {
  if (!isRecord(value) || value.schemaVersion !== 1 || !isRecord(value.projects)) return null;
  const listed = value.projects;
  const projects: Record<string, ProjectPending> = {};
  for (const key of Object.keys(listed)) {
    const project = projectPendingOf(listed[key]);
    if (project === null) return null;
    // Checked like the others but not kept: a __proto__ key would change the map's prototype instead of adding an entry.
    if (key !== '__proto__') projects[key] = project;
  }
  return { schemaVersion: 1, projects };
}

export function transitionStorePath(): string {
  return getGlobalOmcStatePath('memory', STORE_FILE);
}

function readStore(): TransitionStore {
  const path = transitionStorePath();
  const damaged = new DamagedListError(`not-reviewed list is damaged; it is left unchanged and shows nothing new: ${path}`);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, projects: {} };
    throw new TransitionError(`not-reviewed list cannot be read: ${path}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw damaged;
  }
  const store = storeOf(json);
  if (store === null) throw damaged;
  return store;
}

// Runs mutate on the list under the file lock and writes it back when mutate changed it. A throw from mutate writes nothing.
function mutateStore<T>(mutate: (store: TransitionStore) => T): T {
  const path = transitionStorePath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLockSync(
    lockPathFor(path),
    () => {
      const store = readStore();
      const before = JSON.stringify(store);
      const result = mutate(store);
      if (JSON.stringify(store) !== before) atomicWriteJsonSync(path, store, undefined, undefined, true);
      return result;
    },
    { timeoutMs: STORE_LOCK_TIMEOUT_MS },
  );
}

function storageKeyOf(root: string): string {
  return projectStorageKey(resolveProject(root) ?? registerProject(root));
}

/**
 * The project's directives and manual notes that the session start shows before consent: an active directive and a note with text,
 * conflicted or not. Automatic notes are left out, because they are shown without approval. A note that a wiki page serves is listed too,
 * so the list keeps it while the page serves it and shows it again once the page is withdrawn; its identifier goes into `served`.
 */
function recordItemsOf(root: string, memory: ProjectMemory | null, now: number, served: Set<string>): EligibleItem[] {
  const out: EligibleItem[] = [];
  for (const { directive } of identifiedDirectivesOf(root, memory)) {
    if (!isDirectiveActive(directive, now)) continue;
    out.push({
      scope: 'project',
      title: directive.directive,
      text: directive.directive,
      approvable: approvableOf({ kind: 'directive', directive }),
    });
  }
  for (const { note } of identifiedNotesOf(root, memory)) {
    if (note.content.trim() === '' || isAutomaticNote(note)) continue;
    const approvable = approvableOf({ kind: 'note', note });
    if (isServedByPage(root, note)) served.add(approvable.entryId);
    out.push({ scope: 'project', title: '', text: note.content, approvable });
  }
  return out;
}

/**
 * What a call sees, or null when it must show nothing: the memory file exists but cannot be read, so its items are unknown, or the
 * approvals cannot be read. `key` is the storage key of the project, or null when the project is not registered.
 */
async function snapshotOf(root: string, now: number, key: string | null, reads?: NotReviewedReads): Promise<Snapshot | null> {
  try {
    const memory = reads !== undefined ? reads.memory : await loadProjectMemory(root);
    if (memory === null && existsSync(readableMemoryPath(root))) return null;
    let approved: ReadonlyMap<string, string>;
    if (key === null) approved = new Map<string, string>();
    else if (reads === undefined) approved = approvedHashesUnder(key);
    else if (reads.approved === null) return null;
    else approved = reads.approved;
    const served = new Set<string>();
    const records = recordItemsOf(root, memory, now, served);
    return {
      records,
      live: new Map(records.map((item) => [item.approvable.entryId, item.approvable.sha256] as const)),
      approved,
      served,
      key,
    };
  } catch {
    return null;
  }
}

/**
 * The entries a call leaves on the list. A stored entry goes when its item is approved with the same text, or when its identifier now
 * names other text. An entry whose item is absent stays. A list that is not stored yet takes every unapproved item.
 */
function nextPending(existing: readonly PendingEntry[] | undefined, snap: Snapshot): PendingEntry[] {
  if (existing === undefined) {
    return [...snap.live]
      .filter(([entryId, sha256]) => snap.approved.get(entryId) !== sha256)
      .map(([entryId, sha256]): PendingEntry => ({ entryId, sha256 }));
  }
  return existing.filter((entry) => {
    if (snap.approved.get(entry.entryId) === entry.sha256) return false;
    const current = snap.live.get(entry.entryId);
    return current === undefined || current === entry.sha256;
  });
}

/** The items of the call that the list holds, in the order of the project memory. A note a wiki page serves is not shown. */
function shownOf(snap: Snapshot, pending: readonly PendingEntry[]): EligibleItem[] {
  const listed = new Set(pending.map((entry) => `${entry.entryId}\n${entry.sha256}`));
  return snap.records.filter((item) => !snap.served.has(item.approvable.entryId) && listed.has(`${item.approvable.entryId}\n${item.approvable.sha256}`));
}

/**
 * The list a call leaves when it cannot be written: the stored list of the project, or the first take. Null when the store cannot be read.
 */
function pendingOf(snap: Snapshot): PendingEntry[] | null {
  try {
    // The store is read even without a key, so a damaged list shows nothing, as it does for a registered project.
    const store = readStore();
    const entry: ProjectPending | undefined = snap.key === null ? undefined : store.projects[snap.key];
    return nextPending(entry?.pending, snap);
  } catch {
    return null;
  }
}

/**
 * The rules and manual notes of the project that the session start shows as NOT_REVIEWED_LABEL. The first call for a project takes
 * the list of its rules and notes that no approval covers. Later calls keep only the entries that still match (see nextPending).
 * Returns [] when the memory file or the list cannot be read, or when it is new and cannot be written.
 */
export async function notReviewedItemsOf(root: string, now: number, reads?: NotReviewedReads): Promise<EligibleItem[]> {
  let key: string;
  try {
    key = storageKeyOf(root);
  } catch {
    return [];
  }
  const snap = await snapshotOf(root, now, key, reads);
  if (snap === null) return [];
  let pending: PendingEntry[];
  try {
    pending = mutateStore((store) => {
      const existing: ProjectPending | undefined = store.projects[key];
      const next = nextPending(existing?.pending, snap);
      store.projects[key] = { pending: next };
      return next;
    });
  } catch {
    const fallback = pendingOf(snap);
    if (fallback === null) return [];
    pending = fallback;
  }
  return shownOf(snap, pending);
}

/**
 * The same items as notReviewedItemsOf returns, for a session that must not write (off-record). Registers nothing and writes nothing.
 */
export async function notReviewedItemsReadOnlyOf(root: string, now: number, reads?: NotReviewedReads): Promise<EligibleItem[]> {
  let key: string | null;
  try {
    const project = resolveProject(root);
    key = project === null ? null : projectStorageKey(project);
  } catch {
    return [];
  }
  const snap = await snapshotOf(root, now, key, reads);
  if (snap === null) return [];
  const pending = pendingOf(snap);
  return pending === null ? [] : shownOf(snap, pending);
}

/**
 * Whether the not-reviewed list of the project holds this identifier now. It reads the list and creates nothing, and throws when the list
 * cannot be read, so a caller can report that it could not check. Call it before the approval: an approved item is no longer listed.
 */
export async function isNotReviewed(root: string, entryId: string, now: number): Promise<boolean> {
  const project = resolveProject(root);
  const key = project === null ? null : projectStorageKey(project);
  const snap = await snapshotOf(root, now, key);
  if (snap === null) throw new TransitionError('not-reviewed list cannot be taken: the memory file cannot be read');
  const store = readStore();
  const stored: ProjectPending | undefined = key === null ? undefined : store.projects[key];
  return nextPending(stored?.pending, snap).some(entry => entry.entryId === entryId);
}

/**
 * Takes items off the not-reviewed list of the project: the ones the owner rejected, and the ones the owner approved, so that a later
 * revoke does not bring them back as not reviewed. A removed item stays hidden until it is approved again or its text changes. A list
 * that is not stored yet is taken first, as a start takes it, so the items that stay on it are the ones the listing showed.
 * Throws when the list cannot be taken or written, so the caller can tell the owner.
 */
export async function removeNotReviewed(root: string, entryIds: readonly string[], now: number): Promise<void> {
  const key = storageKeyOf(root);
  const snap = await snapshotOf(root, now, key);
  if (snap === null) throw new TransitionError('not-reviewed list cannot be taken: the memory file cannot be read');
  const removed = new Set(entryIds);
  mutateStore((store) => {
    const existing: ProjectPending | undefined = store.projects[key];
    store.projects[key] = { pending: nextPending(existing?.pending, snap).filter((item) => !removed.has(item.entryId)) };
  });
}

/**
 * Takes items off a not-reviewed list that is already stored for the project, and creates nothing: without a stored list, or when the list
 * cannot be read or written, nothing changes and no error is thrown. Used while OMC_MEMORY is off, which takes no list of its own.
 */
export function removeStoredNotReviewed(root: string, entryIds: readonly string[]): void {
  const project = resolveProject(root);
  if (project === null || !existsSync(transitionStorePath())) return;
  const removed = new Set(entryIds);
  try {
    const key = projectStorageKey(project);
    mutateStore((store) => {
      const existing: ProjectPending | undefined = store.projects[key];
      if (existing === undefined) return;
      store.projects[key] = { pending: existing.pending.filter((item) => !removed.has(item.entryId)) };
    });
  } catch {
    // Left out on purpose: the approval is already saved, and a list that cannot be updated is not reported while OMC_MEMORY is off.
  }
}

/**
 * Whether the list can be written now, or its missing directories created: it reads nothing and creates nothing. The write is atomic,
 * so it needs the directory of the list, whether or not the list file exists yet.
 */
function writable(path: string): boolean {
  let dir = dirname(path);
  while (!existsSync(dir)) {
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why the not-reviewed list cannot be read or written, with its effect, or null. It reads the list and creates nothing.
 */
export function notReviewedListGapOf(): { detail: string; effect: string } | null {
  const path = transitionStorePath();
  try {
    readStore();
  } catch (error) {
    return {
      detail: error instanceof Error ? error.message : String(error),
      effect: 'The session start shows no rule or note as not reviewed until the list is repaired; the list is left unchanged.',
    };
  }
  if (writable(path)) return null;
  return {
    detail: `not-reviewed list cannot be written: ${path}`,
    effect: 'Approvals and changes are not recorded in the list until it can be written. The session start shows the items the stored list holds, or without a stored list the current unapproved rules and notes as not reviewed.',
  };
}
