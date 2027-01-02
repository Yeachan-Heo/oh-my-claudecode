/**
 * Synchronisation of the memory sets of several devices through a folder the user syncs with their own tool (Syncthing, Dropbox, git).
 * A device pushes its bundle to `<folder>/<device id>/` and pulls the bundles of the other devices.
 *
 * For each element and each device folder the sync compares three versions, each a digest of the element's masked body and meta (without a wiki page's `revision`
 * and without its stored history, which has its own consent): `seen`, the version that folder held at the last pull from it; `live`, the local version now; and
 * `incoming`, the version in the folder.
 * An incoming version equal to `live` or to `seen` changes nothing. A `live` equal to `seen` takes the incoming version, unless that version
 * is older than `live`, which then stays; on a tie of times the local text is kept as a conflict copy too. In any other case both sides changed: the strictly newer `updated` time wins, and a tie takes the incoming version. The losing text is written to
 * `state/memory-sync/conflicts/`, and so is the local text that a masked version replaces, so no text a device wrote is lost.
 * A skill is matched by its location, not by its id: two skill files can share one folder name.
 * Under OMC_MEMORY=1 the checkouts of one memory share its notes, directives, wiki pages and notepad. A pull takes those only from a device folder that is
 * not a checkout of that memory on this machine, so a page removed here does not come back from another checkout's folder. Observations and summaries
 * stay in the events database of the checkout that wrote them, so a pull takes none of them from such a folder either. Each checkout keeps its own skills
 * and the versions it has seen of them.
 * Three things are shared only with a consent the user gave for this project (see SyncConsent): the version history of the wiki pages, the wiki claims, and
 * the global library, which travels in a `global/` folder of the device folder. Without a consent neither leaves this device, and a folder's history, claims or
 * global library is not imported. The claims also need the register (src/features/memory/stores.ts) to list them in its sync scope.
 * Deletions are not propagated. A page deleted here (see recordDeletion) is not imported again from another device's folder: that entry is reported as returned and
 * waits for the user to accept it (acceptReturned). Deletion markers keep a key and a digest, never text, and stay on this device: a project's in its
 * memory folder, a global entry's beside the global library, so every project of this device checks them.
 * A damaged bundle (a critical lint issue or an unreadable one) is rejected; a skill whose location goes
 * through a symbolic link is skipped with a warning and its text goes once to the conflicts; the other devices still import.
 * The team keys of the project (see team-link.ts) travel as `team_keys` in the root index of the device folder, so each device recognises
 * the team copies of the others. A pull adds the keys of the accepted folders to its own key file and never removes one. An export
 * never carries them: it is written without the option that adds the keys.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { lockPathFor, withFileLockSync } from '../../lib/file-lock.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { machineIdReading } from '../../utils/cache-occupancy.js';
import { globalWikiOf } from '../memory/global.js';
import { MEMORY_STORES } from '../memory/stores.js';
import { addTeamKeys, readTeamKeys, TeamKeysError, teamKeysIn } from '../memory/team-link.js';
import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import { type GlobalWiki, pageFileExists, readAllPages, readPage, updateIndexUnsafe, withWikiLock, writePageUnsafe } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import {
  type BundleElement,
  elementsOf,
  isConceptPath,
  readBundleDir,
  refreshBundleIndex,
  renderConcept,
  rootIndexData,
  sha256,
  type UnreadableEntry,
  unreadableEntryNote,
  versionOf,
  writeBundleDir,
} from './bundle.js';
import {
  buildGlobalBundle,
  buildMemoryBundle,
  collectElements,
  hasSkillLink,
  maskElement,
  memoryOmcRootOf,
  pageElement,
  skillPathOf,
} from './collect.js';
import { blacklistRefusalOf, copyName, importMemoryBundle, MAIN_CHECKOUT, skillCheckoutOf, syncKeyOf, unreadableReason } from './import.js';
import { lintBundle } from './lint.js';

export interface SyncOptions {
  projectRoot: string;
  /** The shared folder. */
  dir: string;
  push: boolean;
  pull: boolean;
  /** Takes the entries that this device deleted and a folder carries again (see SyncReport.returned). Without it they are not imported. */
  acceptReturned?: boolean;
  now?: Date;
}

export interface SyncReport {
  /** Files written locally (pushed files and imported elements) and conflict copies kept. */
  changed: number;
  pulled: Array<{ device: string; written: number; unchanged: number; conflicts: number }>;
  rejected: Array<{ device: string; reason: string }>;
  /** Deleted entries that a device folder carries again. Not imported: the user accepts them with acceptReturned. */
  returned: Array<{ device: string; key: string }>;
  /** Deleted entries taken in this run because acceptReturned was given. */
  restored: Array<{ device: string; key: string }>;
  pushed: number;
  /** Notices: a device id that came from another host, and parts of a bundle that were not imported. */
  warnings: string[];
  /** 0 when every bundle was accepted, 2 when one was rejected. */
  code: 0 | 2;
}

export interface DeviceIdentity {
  id: string;
  /** Set when a device id was recorded on another host and a new one is made. */
  warning?: string;
}

/**
 * What this device shares beyond the project elements. Both are off until the user turns them on for the project, and the choice is kept there.
 * Each consent covers sending and taking: a device without it neither sends nor imports that part.
 */
export interface SyncConsent {
  /** The stored versions of the wiki pages (the `history` of each page), as the bundle carries them. */
  history: boolean;
  /** The wiki claims, sent and taken as `claim` elements. An update of OMC never starts sending them: this consent must be given. */
  claims: boolean;
  /** The global library, sent and taken as the `global/` folder of a device folder. */
  global: boolean;
}

/** The kind of a memory entry that a deletion marker names: a page of the project wiki, or of the global library. */
export type SyncScope = 'project' | 'global';

/** The key prefix of the global library in the sync state and in the deletion markers, so a page of each library has its own key. */
const GLOBAL_PREFIX = 'global:';
/** The folder of the global library inside a device folder. */
export const GLOBAL_FOLDER = 'global';

/**
 * The binding a device record keeps instead of the machine id itself: a digest of the machine id, or of the host name where no machine id can be
 * read. Written in the record and in the warning, so the raw id of the machine never reaches a shared folder.
 */
function bindingOf(kind: 'machine' | 'host', value: string): string {
  return `${kind}:${sha256(value).slice(0, 16)}`;
}

/**
 * The random id of this device, created once under the state root and bound to the machine it was made on: the digest of its machine id, or, where
 * this machine has none, of the host name. A renamed host keeps the id. A record made under the host name (the binding of an earlier version, or
 * of a run without a machine id) is kept while the host still has that name, and is then written with the machine binding. Where this machine has
 * no machine id, a record that names neither this host name nor this host's binding is replaced by a new id. An unreadable machine id (a transient
 * read error) keeps an existing record as it is and does not rewrite it. A project copied to another machine (with its state folder) gets a new id
 * there, so the two devices do not share one folder.
 */
export function deviceIdOf(projectRoot: string): DeviceIdentity {
  const reading = machineIdReading();
  const hostBinding = bindingOf('host', hostname());
  const binding = reading.state === 'id' ? bindingOf('machine', reading.id) : hostBinding;
  const stateDir = join(getOmcRoot(projectRoot), 'state');
  const file = join(stateDir, 'device-id');
  let warning: string | undefined;
  if (existsSync(file)) {
    const [idLine = '', recorded = ''] = readFileSync(file, 'utf8').split('\n');
    const id = idLine.trim();
    const recordedBinding = recorded.trim();
    if (id !== '') {
      // A read error cannot tell this machine from another: the record stays as it is.
      if (reading.state === 'unreadable' || recordedBinding === binding) return { id };
      if (recordedBinding === hostBinding || recordedBinding === hostname()) {
        atomicWriteFileSync(file, `${id}\n${binding}\n`);
        return { id };
      }
      warning = `the device id was made on another machine ("${recordedBinding || 'unknown'}"), not on this one; a new device id is made`;
    }
  }
  const id = randomUUID();
  mkdirSync(stateDir, { recursive: true });
  atomicWriteFileSync(file, `${id}\n${binding}\n`);
  return { id, warning };
}

/**
 * The binding that the device record of this checkout holds (see deviceIdOf), or undefined when there is no record. deviceIdOf writes the record of a
 * checkout that has none, so the binding is there once it has run.
 */
function recordedBindingOf(projectRoot: string): string | undefined {
  const file = join(getOmcRoot(projectRoot), 'state', 'device-id');
  if (!existsSync(file)) return undefined;
  const [, recorded = ''] = readFileSync(file, 'utf8').split('\n');
  return recorded.trim() || undefined;
}

/** What one device folder asks of the local elements: the paths to leave out of the import, and the conflict copies to keep. */
interface ConflictPlan {
  /** Incoming concept paths to leave out of this import: the local version is kept. */
  dropped: Set<string>;
  /** Conflict copies to keep, as file name and text. */
  copies: Array<{ name: string; text: string }>;
  /** Sync keys of deleted entries that this folder carries again and that are not accepted: held out of the import. */
  returned: string[];
  /** Sync keys of deleted entries that this folder carries again and that are accepted: imported. */
  restored: string[];
}

/** The version of each element, by its sync key: the digest of its masked body and meta. */
type SyncBase = Record<string, string>;

/** The local elements a pull compares with, by sync key (with the global prefix for the global library). */
type LocalElements = Map<string, BundleElement>;

/** What the sync keeps between runs, in `state/memory-sync/base.json`. */
interface SyncState {
  /** Per device folder: the version of each shared element (note, directive, wiki page, notepad) in that folder at the last pull from it, by sync key. */
  devices: Record<string, SyncBase>;
  /** Per checkout (see skillCheckoutOf): per device folder, the version of each skill in that folder at the last pull from it, by sync key. */
  skills: Record<string, Record<string, SyncBase>>;
  /** Per device folder: the version of each page of the global library in its `global/` folder at the last pull, by sync key with the global prefix. */
  globals: Record<string, SyncBase>;
  /** The checkouts of this memory registered on this machine (OMC_MEMORY=1). Their folders hold the same shared elements, so a pull takes only their skills. */
  worktrees: WorktreeEntry[];
}

/** A checkout of the memory: its device id, and the binding its device record held when it registered (see deviceIdOf). */
interface WorktreeEntry {
  id: string;
  binding: string;
}

const CONFLICT_KINDS = new Set(['note', 'directive', 'wiki', 'claim', 'skill', 'notepad']);
/** The kinds that only the claims consent lets a device send or take. */
const CLAIM_KINDS: ReadonlySet<string> = new Set(['claim']);
/**
 * What a pull never takes from a device folder that is a checkout of this memory on this machine: the elements the checkouts share (notes, directives,
 * wiki pages, notepad), and the events, which stay in the events database of the checkout that wrote them.
 */
const NOT_FROM_CHECKOUT_FOLDER = new Set(['note', 'directive', 'wiki', 'claim', 'notepad', 'observation', 'summary']);

function syncDirOf(projectRoot: string): string {
  return join(memoryOmcRootOf(projectRoot), 'state', 'memory-sync');
}

function baseFile(projectRoot: string): string {
  return join(syncDirOf(projectRoot), 'base.json');
}

function consentFile(projectRoot: string): string {
  return join(syncDirOf(projectRoot), 'consent.json');
}

/**
 * The file of the deletion markers of a scope: a project's markers stay in its memory folder, the global library's beside the library, so every
 * project of this device reads the same global markers.
 */
function markersFileOf(projectRoot: string | null, scope: SyncScope): string {
  if (scope === 'global') return join(dirname(globalWikiDir()), 'deleted.json');
  if (projectRoot === null) throw new Error('a project entry needs its project root');
  return join(syncDirOf(projectRoot), 'deleted.json');
}

const NO_CONSENT: SyncConsent = { history: false, claims: false, global: false };

/** The consents the user gave for this project. A missing file keeps none; an unreadable one keeps none as well. */
export function consentOf(projectRoot: string): SyncConsent {
  const file = consentFile(projectRoot);
  if (!existsSync(file)) return { ...NO_CONSENT };
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<SyncConsent>;
    return { history: stored.history === true, claims: stored.claims === true, global: stored.global === true };
  } catch {
    return { ...NO_CONSENT };
  }
}

/** Keeps the given consents for the project, and leaves the others as they are. Returns the consents now kept. */
export function setConsent(projectRoot: string, change: Partial<SyncConsent>): SyncConsent {
  const next = { ...consentOf(projectRoot), ...change };
  mkdirSync(syncDirOf(projectRoot), { recursive: true });
  atomicWriteFileSync(consentFile(projectRoot), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/**
 * Whether the wiki claims travel for this project: the register lists them in its sync scope (an answer other than `no`), and the user gave the
 * claims consent. Sending and taking both need it, so a device without the consent neither sends nor imports a claim.
 */
function claimsSharedWith(consent: SyncConsent): boolean {
  const store = MEMORY_STORES.find((candidate) => candidate.id === 'wiki-claims');
  return store !== undefined && store.sync.kind !== 'no' && consent.claims;
}

/** The sync key of an element as a deletion marker and the sync state name it: the project key, or the global one with its prefix. */
function keyOfScope(element: BundleElement, scope: SyncScope): string {
  return `${scope === 'global' ? GLOBAL_PREFIX : ''}${syncKeyOf(element)}`;
}

/**
 * The deletion markers of one file: the sync key of each deleted page and the digest of its masked version. No text, and no other field: the
 * file stays on this device. Unreadable markers throw, so a sync never imports an entry it cannot tell apart from a deleted one.
 */
function readMarkers(file: string): Map<string, string> {
  const markers = new Map<string, string>();
  if (!existsSync(file)) return markers;
  const stored = JSON.parse(readFileSync(file, 'utf8')) as { entries?: Array<{ key?: unknown; version?: unknown }> };
  for (const entry of stored.entries ?? []) {
    if (typeof entry.key === 'string' && typeof entry.version === 'string') markers.set(entry.key, entry.version);
  }
  return markers;
}

/** The lock of a markers file: 5s to wait for another change, as the wiki lock has. */
const MARKERS_LOCK = { timeoutMs: 5_000, retryDelayMs: 50 };

/**
 * Changes the markers of one file: reads it, applies the change and writes it atomically, all under the lock of the file. Two changes, from
 * two projects or a pull and a deletion, never lose one another's marker.
 */
function updateMarkers(file: string, change: (markers: Map<string, string>) => void): void {
  withFileLockSync(lockPathFor(file), () => {
    const markers = readMarkers(file);
    change(markers);
    mkdirSync(dirname(file), { recursive: true });
    const entries = [...markers].map(([key, version]) => ({ key, version }));
    atomicWriteFileSync(file, `${JSON.stringify({ entries }, null, 2)}\n`);
  }, MARKERS_LOCK);
}

/** Removes the markers of the given keys from one file, when there are any. */
function forgetMarkers(file: string, keys: readonly string[]): void {
  if (keys.length === 0) return;
  updateMarkers(file, (markers) => {
    for (const key of keys) markers.delete(key);
  });
}

/**
 * Records that a page was deleted on this device. Call it before the page's files are removed. Its key and the digest of its masked version are kept,
 * never its text. A folder of another device that still holds the page then does not bring it back: the pull reports it as returned, and it is
 * imported only when the user accepts it (acceptReturned). A page that comes back with a different version is a new entry and is not held.
 * A global entry needs no project, so its projectRoot is null: its marker sits beside the library.
 */
export function recordDeletion(projectRoot: string | null, page: BundleElement, scope: SyncScope): void {
  const key = keyOfScope(page, scope);
  const version = markedVersionOf(maskElement(page));
  updateMarkers(markersFileOf(projectRoot, scope), (markers) => {
    markers.set(key, version);
  });
}

/**
 * The version of an element as the sync compares it: its digest without `meta.history`. The history has its own consent, so a change of history
 * alone is not a change of the page. An element without history has the digest versionOf gives.
 */
function shareVersionOf(element: Pick<BundleElement, 'body' | 'meta'>): string {
  if (element.meta.history === undefined) return versionOf(element);
  const meta = { ...element.meta };
  delete meta.history;
  return versionOf({ body: element.body, meta });
}

/**
 * The version a deletion marker keeps and a pull compares: the share version without the recall approval, which belongs to each device. A page
 * that comes back with the same text and another approval is still the deleted page.
 */
function markedVersionOf(element: Pick<BundleElement, 'body' | 'meta'>): string {
  const frontmatter = element.meta.frontmatter as WikiPageFrontmatter | undefined;
  if (frontmatter === undefined) return shareVersionOf(element);
  const kept: WikiPageFrontmatter = { ...frontmatter };
  delete kept.recall;
  delete kept.recall_summary;
  return shareVersionOf({ body: element.body, meta: { ...element.meta, frontmatter: kept } });
}

/**
 * The bundle files with the stored versions of each wiki page taken out of its `meta.history`. A device without the history consent imports the
 * pages as they are now: the history of a folder stays out of its wiki.
 */
function withoutHistoryOf(files: Map<string, string>): Map<string, string> {
  const kept = new Map(files);
  const bundleId = String(rootIndexData(files)?.bundle_id ?? '');
  const at = new Date().toISOString();
  let stripped = false;
  for (const [path, text] of files) {
    if (!isConceptPath(path)) continue;
    const [element] = elementsOf(new Map([[path, text]]));
    if (element.meta.history === undefined) continue;
    const meta = { ...element.meta };
    delete meta.history;
    kept.set(path, renderConcept({ ...element, meta }, bundleId, at));
    stripped = true;
  }
  if (stripped) refreshBundleIndex(kept);
  return kept;
}

/** The files of a device folder that belong to its project bundle: everything but the `global/` folder, which is the global library's. */
function projectFilesOf(files: Map<string, string>): Map<string, string> {
  return new Map([...files].filter(([path]) => !path.startsWith(`${GLOBAL_FOLDER}/`)));
}

/**
 * The checkouts of this memory that were registered on this machine. An entry of another machine has another binding, so it is a device of its own;
 * an entry in another form (an earlier version kept device ids only) is dropped.
 */
function worktreesOf(stored: unknown, binding: string | undefined): WorktreeEntry[] {
  if (!Array.isArray(stored) || binding === undefined) return [];
  return (stored as Array<Partial<WorktreeEntry> | null>).filter(
    (entry): entry is WorktreeEntry => typeof entry?.id === 'string' && entry.binding === binding,
  );
}

/** The device ids of the checkouts of this memory on this machine, under OMC_MEMORY=1: their folders hold no shared element to take. */
function checkoutIdsOf(state: SyncState): Set<string> {
  return memorySwitch('memory', process.env) ? new Set(state.worktrees.map((entry) => entry.id)) : new Set();
}

/** The device folders of the other checkouts of this memory on this machine, as a pull of this checkout takes them. */
export function checkoutFoldersOf(projectRoot: string): ReadonlySet<string> {
  return checkoutIdsOf(readState(projectRoot, recordedBindingOf(projectRoot)));
}

function emptyState(): SyncState {
  return { devices: {}, skills: {}, globals: {}, worktrees: [] };
}

function readState(projectRoot: string, binding: string | undefined): SyncState {
  const file = baseFile(projectRoot);
  const state = emptyState();
  if (!existsSync(file)) return state;
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<SyncState>;
    state.skills = stored.skills ?? {};
    state.globals = stored.globals ?? {};
    state.worktrees = worktreesOf(stored.worktrees, binding);
    // An earlier version kept the skills of every checkout in `devices`: they are the main worktree's, as the journal of an earlier version is.
    for (const [device, base] of Object.entries(stored.devices ?? {})) {
      const shared: SyncBase = {};
      for (const [key, version] of Object.entries(base)) {
        if (!key.startsWith('skill:')) {
          shared[key] = version;
          continue;
        }
        const main = state.skills[MAIN_CHECKOUT] ?? {};
        main[device] = { ...main[device], [key]: version };
        state.skills[MAIN_CHECKOUT] = main;
      }
      state.devices[device] = shared;
    }
    return state;
  } catch {
    return emptyState();
  }
}

/** The conflict-kind elements of a bundle, each with its path in the bundle and its sync key (with the prefix of its library). */
function conflictElementsOf(incoming: Map<string, string>, prefix: string): Array<{ path: string; key: string; element: BundleElement }> {
  const found: Array<{ path: string; key: string; element: BundleElement }> = [];
  for (const path of [...incoming.keys()].filter(isConceptPath)) {
    const [element] = elementsOf(new Map([[path, incoming.get(path) ?? '']]));
    if (CONFLICT_KINDS.has(element.kind)) found.push({ path, key: `${prefix}${syncKeyOf(element)}`, element });
  }
  return found;
}

/**
 * The bundle of a device folder that is a checkout of this memory on this machine, as a pull takes it: without the elements of
 * NOT_FROM_CHECKOUT_FOLDER. Its skills stay, and the rest of the bundle with them.
 */
function takenFromCheckoutFolder(files: Map<string, string>): Map<string, string> {
  return withoutKindsOf(files, NOT_FROM_CHECKOUT_FOLDER);
}

/** The bundle without the concept files of the given kinds. The index is refreshed when a file is left out. */
function withoutKindsOf(files: Map<string, string>, kinds: ReadonlySet<string>): Map<string, string> {
  const kept = new Map<string, string>();
  let left = false;
  for (const [path, text] of files) {
    if (isConceptPath(path) && kinds.has(elementsOf(new Map([[path, text]]))[0].kind)) {
      left = true;
      continue;
    }
    kept.set(path, text);
  }
  if (left) refreshBundleIndex(kept);
  return kept;
}

/** Whether the import can write a skill on this device: its location does not go through a symbolic link. */
function skillWritable(projectRoot: string, element: BundleElement): boolean {
  try {
    skillPathOf(projectRoot, element.meta.location);
    return true;
  } catch {
    return false;
  }
}

/** The local text of an element as a conflict copy: unmasked, and named for the device whose bundle it was compared with. */
function localCopy(raw: BundleElement, device: string, now: Date, stamp: string): { name: string; text: string } {
  return {
    name: copyName(stamp, device, 'local', syncKeyOf(raw)),
    text: renderConcept(raw, device, now.toISOString()),
  };
}

/**
 * Compares each incoming element with the local one of the same key, against the version this device last pulled from the folder. `local` is the
 * local elements as they are now; the caller reads them again for each folder, so it sees the folders pulled before. A deleted entry that the folder
 * carries again (see recordDeletion) is held, or restored when `acceptReturned` is given.
 */
function planConflicts(
  projectRoot: string,
  incoming: Map<string, string>,
  device: string,
  now: Date,
  seenFrom: SyncBase,
  local: LocalElements,
  prefix: string,
  markers: ReadonlyMap<string, string>,
  acceptReturned: boolean,
): ConflictPlan {
  const plan: ConflictPlan = { dropped: new Set(), copies: [], returned: [], restored: [] };
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  for (const { path, key, element } of conflictElementsOf(incoming, prefix)) {
    const raw = local.get(key);
    if (element.kind === 'skill' && !skillWritable(projectRoot, element)) {
      // The import leaves this skill out (a symbolic link on its location), so its text would be lost here: it is kept once as a conflict copy,
      // unless the local element already has it or this folder held it at the last pull. It is not dropped from the import, so the import still warns.
      const localVersion = raw === undefined ? undefined : shareVersionOf(maskElement(raw));
      const folderVersion = shareVersionOf(element);
      if (folderVersion !== seenFrom[key] && folderVersion !== localVersion) {
        plan.copies.push({ name: copyName(stamp, device, 'incoming', key), text: incoming.get(path) ?? '' });
      }
      continue;
    }
    if (!raw) {
      // A deleted entry that this folder carries again is held until the user accepts it. A version that differs from the deleted one is new.
      // A marker written before markedVersionOf kept the approval in its version, so it is matched with the share version as well.
      const marked = markers.get(key);
      if (marked === markedVersionOf(element) || marked === shareVersionOf(element)) {
        if (acceptReturned) plan.restored.push(key);
        else {
          plan.returned.push(key);
          plan.dropped.add(path);
        }
      }
      continue; // new here: the import creates it, unless it is held above
    }
    const live = maskElement(raw);
    const liveVersion = shareVersionOf(live);
    const incomingVersion = shareVersionOf(element);
    if (incomingVersion === liveVersion) continue; // the same once masked: nothing to take and nothing to keep
    const seen: string | undefined = seenFrom[key];
    if (incomingVersion === seen) {
      plan.dropped.add(path); // this folder has not changed since the last pull from it: the local version stays
      continue;
    }
    if (liveVersion === seen) {
      // Only this folder changed. An older version does not replace the newer local one: the local text stays and the folder's text is kept
      // once as a conflict copy. An unreadable time counts as older, as in the rule below.
      const incomingTime = Date.parse(element.updated);
      const liveTime = Date.parse(live.updated);
      if (!(incomingTime >= liveTime)) {
        plan.dropped.add(path);
        plan.copies.push({ name: copyName(stamp, device, 'incoming', key), text: incoming.get(path) ?? '' });
        continue;
      }
      // Otherwise take its version. The local text is kept first when the masking changes it, and also on a tie of times, where the
      // folder's version wins and the local text would otherwise be lost.
      if (versionOf(raw) !== liveVersion || incomingTime === liveTime) plan.copies.push(localCopy(raw, device, now, stamp));
      continue;
    }
    // Both sides changed. The strictly newer `updated` wins and an equal one takes the incoming version; an unreadable time keeps the
    // local version. The loser is kept as a conflict copy.
    if (Date.parse(element.updated) >= Date.parse(live.updated)) {
      plan.copies.push(localCopy(raw, device, now, stamp));
    } else {
      plan.dropped.add(path);
      plan.copies.push({ name: copyName(stamp, device, 'incoming', key), text: incoming.get(path) ?? '' });
    }
  }
  return plan;
}

/** The local project elements, unmasked: a conflict copy keeps the local text as it is. The comparisons use the masked form. */
async function projectLocalOf(projectRoot: string, claims: boolean): Promise<LocalElements> {
  return new Map(
    (await collectElements(projectRoot, { masked: false, events: false, includeClaims: claims })).map((element) => [syncKeyOf(element), element] as const),
  );
}

/** The pages of the global library, unmasked, by sync key with the global prefix. */
function globalLocalOf(wiki: GlobalWiki): LocalElements {
  const local: LocalElements = new Map();
  for (const page of readAllPages(wiki)) {
    const element = pageElement(page);
    local.set(`${GLOBAL_PREFIX}${syncKeyOf(element)}`, element);
  }
  return local;
}

/** The recall approval belongs to this device: a page from a folder takes none, and keeps the approval it has here (a new page has none). */
function localRecallOf(frontmatter: WikiPageFrontmatter, live: WikiPage | null): WikiPageFrontmatter {
  const next: WikiPageFrontmatter = { ...frontmatter };
  delete next.recall;
  delete next.recall_summary;
  if (live !== null && live.frontmatter.recall !== undefined) next.recall = live.frontmatter.recall;
  if (live !== null && live.frontmatter.recall_summary !== undefined) next.recall_summary = live.frontmatter.recall_summary;
  return next;
}

/**
 * Writes the pages of a global folder into the global library, where the page differs once masked. Returns the count of written and unchanged pages.
 * Throws before any write when a page cannot be read, so a damaged page leaves the library as it was.
 */
function writeGlobalPages(wiki: GlobalWiki, files: Map<string, string>): { written: number; unchanged: number } {
  const toWrite: WikiPage[] = [];
  let unchanged = 0;
  for (const element of elementsOf(files)) {
    if (element.kind !== 'wiki') continue;
    const filename = `${element.id}.md`;
    const live = readPage(wiki, filename);
    if (live === null && pageFileExists(wiki, filename)) throw new Error(`global library page ${filename} cannot be read`);
    if (live !== null && shareVersionOf(maskElement(pageElement(live))) === shareVersionOf(element)) {
      unchanged++;
      continue;
    }
    toWrite.push({ filename, frontmatter: localRecallOf(element.meta.frontmatter as WikiPageFrontmatter, live), content: element.body });
  }
  if (toWrite.length > 0) {
    withWikiLock(wiki, () => {
      for (const page of toWrite) writePageUnsafe(wiki, page);
      updateIndexUnsafe(wiki);
    });
  }
  return { written: toWrite.length, unchanged };
}

/** Synchronises with the shared folder. Pulls first, so the push carries what was pulled. */
export async function syncMemory(options: SyncOptions): Promise<SyncReport> {
  const now = options.now ?? new Date();
  // Named before anything is written: the skills and the sync state of this checkout are keyed by it.
  const checkout = skillCheckoutOf(options.projectRoot);
  if (checkout === null) throw new Error(`the checkout of ${options.projectRoot} cannot be read from git; nothing was synced`);
  const memoryOmc = memoryOmcRootOf(options.projectRoot);
  const identity = deviceIdOf(options.projectRoot);
  const device = identity.id;
  const shared = resolve(options.dir);
  mkdirSync(shared, { recursive: true });
  const report: SyncReport = { changed: 0, pulled: [], rejected: [], returned: [], restored: [], pushed: 0, warnings: identity.warning ? [identity.warning] : [], code: 0 };
  const conflictDir = join(memoryOmc, 'state', 'memory-sync', 'conflicts');
  const binding = recordedBindingOf(options.projectRoot);
  const state = readState(options.projectRoot, binding);
  const consent = consentOf(options.projectRoot);
  const claimsShared = claimsSharedWith(consent);
  // Under OMC_MEMORY=1 this checkout is registered on this machine, so the other checkouts of the memory take only its skills from its folder.
  const registering = binding !== undefined && memorySwitch('memory', process.env) && !state.worktrees.some((entry) => entry.id === device);
  if (registering) state.worktrees.push({ id: device, binding });
  const worktrees = checkoutIdsOf(state);
  const markers: Record<SyncScope, Map<string, string>> = {
    project: readMarkers(markersFileOf(options.projectRoot, 'project')),
    global: readMarkers(markersFileOf(options.projectRoot, 'global')),
  };
  const restoredKeys: Record<SyncScope, string[]> = { project: [], global: [] };
  const acceptReturned = options.acceptReturned === true;

  if (options.pull) {
    const teamKeys: string[] = [];
    for (const entry of readdirSync(shared).sort()) {
      const path = join(shared, entry);
      // Hidden entries are not devices: a sync folder holds tool state such as .git or .stfolder.
      if (entry.startsWith('.') || entry === device) continue;
      // A dangling link or a folder removed mid-sync is not a device: skip it and keep the other devices.
      try {
        if (!statSync(path).isDirectory()) continue;
      } catch {
        continue;
      }
      let read: Map<string, string>;
      try {
        read = readBundleDir(path);
      } catch (error) {
        report.rejected.push({ device: entry, reason: `unreadable: ${(error as Error).message}` });
        continue;
      }
      const incoming = projectFilesOf(read);
      const lint = lintBundle(incoming);
      if (lint.code === 2) {
        const reasons = lint.issues.filter((issue) => issue.severity === 'critical').map((issue) => issue.code);
        report.rejected.push({ device: entry, reason: `lint: ${reasons.join(', ')}` });
        continue;
      }
      // Checked before any conflict copy is written: a bundle the import would refuse leaves no copies behind.
      const unreadable = unreadableReason(incoming);
      if (unreadable !== undefined) {
        report.rejected.push({ device: entry, reason: `unreadable: ${unreadable}` });
        continue;
      }
      // The blacklist is checked on the whole bundle, dropped elements included, before any conflict copy is written.
      const blacklisted = blacklistRefusalOf(options.projectRoot, incoming);
      if (blacklisted !== undefined) {
        report.rejected.push({ device: entry, reason: blacklisted });
        continue;
      }
      // A device folder of another checkout of this memory on this machine: its shared elements and events are not taken (see takenFromCheckoutFolder).
      const worktree = worktrees.has(entry);
      const fromFolder = worktree ? takenFromCheckoutFolder(incoming) : incoming;
      // Without the claims consent the folder's claims are neither compared nor imported: this device takes none.
      const taken = claimsShared ? fromFolder : withoutKindsOf(fromFolder, CLAIM_KINDS);
      const folder = consent.history ? taken : withoutHistoryOf(taken);
      try {
        const seenFrom: SyncBase = { ...(state.devices[entry] ?? {}), ...(state.skills[checkout]?.[entry] ?? {}) };
        const local = await projectLocalOf(options.projectRoot, claimsShared);
        const plan = planConflicts(options.projectRoot, folder, entry, now, seenFrom, local, '', markers.project, acceptReturned);
        const kept = new Map(folder);
        if (plan.dropped.size > 0) {
          for (const path of plan.dropped) kept.delete(path);
          refreshBundleIndex(kept);
        }
        if (plan.copies.length > 0) {
          mkdirSync(conflictDir, { recursive: true });
          for (const copy of plan.copies) atomicWriteFileSync(join(conflictDir, copy.name), copy.text);
        }
        const result = await importMemoryBundle({ projectRoot: options.projectRoot, files: kept });
        if (result.refused !== undefined) {
          report.rejected.push({ device: entry, reason: result.refused });
          continue;
        }
        teamKeys.push(...teamKeysIn(rootIndexData(incoming)));
        for (const key of plan.restored) {
          markers.project.delete(key);
          restoredKeys.project.push(key);
          report.restored.push({ device: entry, key });
        }
        for (const key of plan.returned) report.returned.push({ device: entry, key });
        // The bundle is in: this device has seen its folder as it is now. An element the import skipped is seen too, so it is not
        // retried, and its conflict copies are not made again. A skill or the notepad whose file could not be written is the exception: it
        // keeps the version this folder held at the last pull, or no version when there was none, so the next pull takes it again.
        const previousShared = state.devices[entry] ?? {};
        const previousSkills = state.skills[checkout]?.[entry] ?? {};
        const sharedVersions: SyncBase = {};
        const skillVersions: SyncBase = {};
        for (const { key, element } of conflictElementsOf(folder, '')) {
          if (element.kind === 'skill') skillVersions[key] = shareVersionOf(element);
          else sharedVersions[key] = shareVersionOf(element);
        }
        for (const element of result.failed) {
          const key = syncKeyOf(element);
          const versions = element.kind === 'skill' ? skillVersions : sharedVersions;
          const previous = element.kind === 'skill' ? previousSkills : previousShared;
          if (previous[key] === undefined) delete versions[key];
          else versions[key] = previous[key];
        }
        if (!worktree) state.devices[entry] = sharedVersions;
        state.skills[checkout] = { ...state.skills[checkout], [entry]: skillVersions };
        report.warnings.push(...result.warnings.map((warning) => `${entry}: ${warning}`));
        report.pulled.push({ device: entry, written: result.written, unchanged: result.unchanged, conflicts: plan.copies.length });
        report.changed += result.written + plan.copies.length;
      } catch (error) {
        // One bundle that fails does not stop the others.
        report.rejected.push({ device: entry, reason: `error: ${(error as Error).message}` });
      }
    }
    try {
      addTeamKeys(options.projectRoot, teamKeys);
    } catch (error) {
      if (!(error instanceof TeamKeysError)) throw error;
      report.warnings.push(`team keys were not taken: ${error.message}`);
    }

    // The global library travels only with its consent, and a checkout of this memory shares one global library with the others on this machine,
    // so its folder is not taken either.
    if (consent.global) {
      for (const entry of readdirSync(shared).sort()) {
        if (entry.startsWith('.') || entry === device || worktrees.has(entry)) continue;
        const dir = join(shared, entry, GLOBAL_FOLDER);
        if (!existsSync(dir)) continue;
        try {
          if (!statSync(dir).isDirectory()) continue;
          const files = readBundleDir(dir);
          const lint = lintBundle(files);
          if (lint.code === 2) {
            const reasons = lint.issues.filter((issue) => issue.severity === 'critical').map((issue) => issue.code);
            report.rejected.push({ device: `${entry} ${GLOBAL_FOLDER}`, reason: `lint: ${reasons.join(', ')}` });
            continue;
          }
          const unreadable = unreadableReason(files);
          if (unreadable !== undefined) {
            report.rejected.push({ device: `${entry} ${GLOBAL_FOLDER}`, reason: `unreadable: ${unreadable}` });
            continue;
          }
          const wiki = globalWikiOf(options.projectRoot);
          const blacklisted = blacklistRefusalOf(wiki, files);
          if (blacklisted !== undefined) {
            report.rejected.push({ device: `${entry} ${GLOBAL_FOLDER}`, reason: blacklisted });
            continue;
          }
          const seenFrom = state.globals[entry] ?? {};
          const plan = planConflicts(options.projectRoot, files, entry, now, seenFrom, globalLocalOf(wiki), GLOBAL_PREFIX, markers.global, acceptReturned);
          const kept = new Map(files);
          if (plan.dropped.size > 0) {
            for (const path of plan.dropped) kept.delete(path);
            refreshBundleIndex(kept);
          }
          if (plan.copies.length > 0) {
            mkdirSync(conflictDir, { recursive: true });
            for (const copy of plan.copies) atomicWriteFileSync(join(conflictDir, copy.name), copy.text);
          }
          const written = writeGlobalPages(wiki, kept);
          for (const key of plan.restored) {
            markers.global.delete(key);
            restoredKeys.global.push(key);
            report.restored.push({ device: entry, key });
          }
          for (const key of plan.returned) report.returned.push({ device: entry, key });
          const versions: SyncBase = {};
          for (const { key, element } of conflictElementsOf(files, GLOBAL_PREFIX)) versions[key] = shareVersionOf(element);
          state.globals[entry] = versions;
          report.pulled.push({ device: `${entry} ${GLOBAL_FOLDER}`, written: written.written, unchanged: written.unchanged, conflicts: plan.copies.length });
          report.changed += written.written + plan.copies.length;
        } catch (error) {
          report.rejected.push({ device: `${entry} ${GLOBAL_FOLDER}`, reason: `error: ${(error as Error).message}` });
        }
      }
    }
    forgetMarkers(markersFileOf(options.projectRoot, 'project'), restoredKeys.project);
    forgetMarkers(markersFileOf(options.projectRoot, 'global'), restoredKeys.global);
  }

  if (options.push) {
    const deviceDir = join(shared, device);
    const skipped: string[] = [];
    const unreadable: UnreadableEntry[] = [];
    // The earlier bundle of this device folder is read only while a skill folder holds a link. Then it is passed, so a skill under a folder left
    // out now stays in the folder; an entry of it that cannot be read is skipped with a warning.
    const previous = existsSync(deviceDir) && hasSkillLink(options.projectRoot)
      ? readBundleDir(deviceDir, (path, reason) => { unreadable.push({ path, reason }); })
      : undefined;
    const files = await buildMemoryBundle({
      projectRoot: options.projectRoot,
      bundleId: device,
      now,
      skipped,
      previous,
      includeHistory: consent.history,
      includeClaims: claimsShared,
    });
    skipped.push(...unreadable.map((entry) => unreadableEntryNote(entry, files)));
    report.warnings.push(...skipped.map((item) => `push: skipped: ${item}`));
    let keys: string[] = [];
    try {
      keys = readTeamKeys(options.projectRoot);
    } catch (error) {
      if (!(error instanceof TeamKeysError)) throw error;
      report.warnings.push(`push: ${error.message}; the team keys are not pushed`);
    }
    if (keys.length > 0) refreshBundleIndex(files, { teamKeys: keys });
    const written = writeBundleDir(deviceDir, files).written;
    report.pushed = written;
    report.changed += written;
    // The global library is sent only with its consent. Without it, a folder left by an earlier consent is removed, so no other device takes it.
    const globalDir = join(deviceDir, GLOBAL_FOLDER);
    if (consent.global) report.changed += writeBundleDir(globalDir, buildGlobalBundle(globalWikiOf(options.projectRoot), device, now)).written;
    else rmSync(globalDir, { recursive: true, force: true });
  }

  if (options.pull || registering) {
    mkdirSync(join(memoryOmc, 'state', 'memory-sync'), { recursive: true });
    atomicWriteFileSync(baseFile(options.projectRoot), `${JSON.stringify(state, null, 2)}\n`);
  }
  report.code = report.rejected.length > 0 ? 2 : 0;
  return report;
}
