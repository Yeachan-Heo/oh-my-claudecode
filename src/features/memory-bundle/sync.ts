/**
 * Synchronisation of the memory sets of several devices through a folder the user syncs with their own tool (Syncthing, Dropbox, git).
 * A device pushes its bundle to `<folder>/<device id>/` and pulls the bundles of the other devices.
 *
 * For each element and each device folder the sync compares three versions, each a digest of the element's masked body and meta (without a wiki page's `revision`):
 * `seen`, the version that folder held at the last pull from it; `live`, the local version now; and `incoming`, the version in the folder.
 * An incoming version equal to `live` or to `seen` changes nothing. A `live` equal to `seen` takes the incoming version, unless that version
 * is older than `live`, which then stays; on a tie of times the local text is kept as a conflict copy too. In any other case both sides changed: the strictly newer `updated` time wins, and a tie takes the incoming version. The losing text is written to
 * `state/memory-sync/conflicts/`, and so is the local text that a masked version replaces, so no text a device wrote is lost.
 * A skill is matched by its location, not by its id: two skill files can share one folder name.
 * Under OMC_MEMORY=1 the checkouts of one memory share its notes, directives, wiki pages and notepad. A pull takes those only from a device folder that is
 * not a checkout of that memory on this machine, so a page removed here does not come back from another checkout's folder. Observations and summaries
 * stay in the events database of the checkout that wrote them, so a pull takes none of them from such a folder either. Each checkout keeps its own skills
 * and the versions it has seen of them.
 * Deletions are not propagated. A damaged bundle (a critical lint issue or an unreadable one) is rejected; a skill whose location goes
 * through a symbolic link is skipped with a warning and its text goes once to the conflicts; the other devices still import.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { machineIdReading } from '../../utils/cache-occupancy.js';
import {
  type BundleElement,
  elementsOf,
  isConceptPath,
  readBundleDir,
  refreshBundleIndex,
  renderConcept,
  sha256,
  type UnreadableEntry,
  unreadableEntryNote,
  versionOf,
  writeBundleDir,
} from './bundle.js';
import { buildMemoryBundle, collectElements, hasSkillLink, maskElement, memoryOmcRootOf, skillPathOf } from './collect.js';
import { blacklistRefusalOf, copyName, importMemoryBundle, MAIN_CHECKOUT, skillCheckoutOf, syncKeyOf, unreadableReason } from './import.js';
import { lintBundle } from './lint.js';

export interface SyncOptions {
  projectRoot: string;
  /** The shared folder. */
  dir: string;
  push: boolean;
  pull: boolean;
  now?: Date;
}

export interface SyncReport {
  /** Files written locally (pushed files and imported elements) and conflict copies kept. */
  changed: number;
  pulled: Array<{ device: string; written: number; unchanged: number; conflicts: number }>;
  rejected: Array<{ device: string; reason: string }>;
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
}

/** The version of each element, by its sync key: the digest of its masked body and meta. */
type SyncBase = Record<string, string>;

/** What the sync keeps between runs, in `state/memory-sync/base.json`. */
interface SyncState {
  /** Per device folder: the version of each shared element (note, directive, wiki page, notepad) in that folder at the last pull from it, by sync key. */
  devices: Record<string, SyncBase>;
  /** Per checkout (see skillCheckoutOf): per device folder, the version of each skill in that folder at the last pull from it, by sync key. */
  skills: Record<string, Record<string, SyncBase>>;
  /** The checkouts of this memory registered on this machine (OMC_MEMORY=1). Their folders hold the same shared elements, so a pull takes only their skills. */
  worktrees: WorktreeEntry[];
}

/** A checkout of the memory: its device id, and the binding its device record held when it registered (see deviceIdOf). */
interface WorktreeEntry {
  id: string;
  binding: string;
}

const CONFLICT_KINDS = new Set(['note', 'directive', 'wiki', 'skill', 'notepad']);
/**
 * What a pull never takes from a device folder that is a checkout of this memory on this machine: the elements the checkouts share (notes, directives,
 * wiki pages, notepad), and the events, which stay in the events database of the checkout that wrote them.
 */
const NOT_FROM_CHECKOUT_FOLDER = new Set(['note', 'directive', 'wiki', 'notepad', 'observation', 'summary']);

function baseFile(projectRoot: string): string {
  return join(memoryOmcRootOf(projectRoot), 'state', 'memory-sync', 'base.json');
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

function readState(projectRoot: string, binding: string | undefined): SyncState {
  const file = baseFile(projectRoot);
  const state: SyncState = { devices: {}, skills: {}, worktrees: [] };
  if (!existsSync(file)) return state;
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<SyncState>;
    state.skills = stored.skills ?? {};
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
    return { devices: {}, skills: {}, worktrees: [] };
  }
}

/** The conflict-kind elements of a bundle, each with its path in the bundle and its sync key. */
function conflictElementsOf(incoming: Map<string, string>): Array<{ path: string; key: string; element: BundleElement }> {
  const found: Array<{ path: string; key: string; element: BundleElement }> = [];
  for (const path of [...incoming.keys()].filter(isConceptPath)) {
    const [element] = elementsOf(new Map([[path, incoming.get(path) ?? '']]));
    if (CONFLICT_KINDS.has(element.kind)) found.push({ path, key: syncKeyOf(element), element });
  }
  return found;
}

/**
 * The bundle of a device folder that is a checkout of this memory on this machine, as a pull takes it: without the elements of
 * NOT_FROM_CHECKOUT_FOLDER. Its skills stay, and the rest of the bundle with them.
 */
function takenFromCheckoutFolder(files: Map<string, string>): Map<string, string> {
  const kept = new Map<string, string>();
  let left = false;
  for (const [path, text] of files) {
    if (isConceptPath(path) && NOT_FROM_CHECKOUT_FOLDER.has(elementsOf(new Map([[path, text]]))[0].kind)) {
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
 * Compares each incoming element with the local one of the same key, against the version this device last pulled from the folder. The
 * local elements are read again for each folder, so `live` is the local version as it is now, after the folders pulled before.
 */
async function planConflicts(projectRoot: string, incoming: Map<string, string>, device: string, now: Date, state: SyncState, checkout: string): Promise<ConflictPlan> {
  const plan: ConflictPlan = { dropped: new Set(), copies: [] };
  // The local elements unmasked: a conflict copy keeps the local text as it is. The comparisons use the masked form.
  const local = new Map((await collectElements(projectRoot, { masked: false, events: false })).map((element) => [syncKeyOf(element), element] as const));
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  // The versions this device folder held at the last pull: the shared ones, and the skills of this checkout. The keys do not overlap.
  const seenFrom: SyncBase = { ...(state.devices[device] ?? {}), ...(state.skills[checkout]?.[device] ?? {}) };
  for (const { path, key, element } of conflictElementsOf(incoming)) {
    const raw = local.get(key);
    if (element.kind === 'skill' && !skillWritable(projectRoot, element)) {
      // The import leaves this skill out (a symbolic link on its location), so its text would be lost here: it is kept once as a conflict copy,
      // unless the local element already has it or this folder held it at the last pull. It is not dropped from the import, so the import still warns.
      const localVersion = raw === undefined ? undefined : versionOf(maskElement(raw));
      const folderVersion = versionOf(element);
      if (folderVersion !== seenFrom[key] && folderVersion !== localVersion) {
        plan.copies.push({ name: copyName(stamp, device, 'incoming', key), text: incoming.get(path) ?? '' });
      }
      continue;
    }
    if (!raw) continue; // new here: the import creates it
    const live = maskElement(raw);
    const liveVersion = versionOf(live);
    const incomingVersion = versionOf(element);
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
  const report: SyncReport = { changed: 0, pulled: [], rejected: [], pushed: 0, warnings: identity.warning ? [identity.warning] : [], code: 0 };
  const conflictDir = join(memoryOmc, 'state', 'memory-sync', 'conflicts');
  const binding = recordedBindingOf(options.projectRoot);
  const state = readState(options.projectRoot, binding);
  // Under OMC_MEMORY=1 this checkout is registered on this machine, so the other checkouts of the memory take only its skills from its folder.
  const registering = binding !== undefined && memorySwitch('memory', process.env) && !state.worktrees.some((entry) => entry.id === device);
  if (registering) state.worktrees.push({ id: device, binding });
  const worktrees = checkoutIdsOf(state);

  if (options.pull) {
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
      let incoming: Map<string, string>;
      try {
        incoming = readBundleDir(path);
      } catch (error) {
        report.rejected.push({ device: entry, reason: `unreadable: ${(error as Error).message}` });
        continue;
      }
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
      const folder = worktree ? takenFromCheckoutFolder(incoming) : incoming;
      try {
        const plan = await planConflicts(options.projectRoot, folder, entry, now, state, checkout);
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
        // The bundle is in: this device has seen its folder as it is now. An element the import skipped is seen too, so it is not
        // retried, and its conflict copies are not made again. A skill or the notepad whose file could not be written is the exception: it
        // keeps the version this folder held at the last pull, or no version when there was none, so the next pull takes it again.
        const previousShared = state.devices[entry] ?? {};
        const previousSkills = state.skills[checkout]?.[entry] ?? {};
        const sharedVersions: SyncBase = {};
        const skillVersions: SyncBase = {};
        for (const { key, element } of conflictElementsOf(folder)) {
          if (element.kind === 'skill') skillVersions[key] = versionOf(element);
          else sharedVersions[key] = versionOf(element);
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
    });
    skipped.push(...unreadable.map((entry) => unreadableEntryNote(entry, files)));
    report.warnings.push(...skipped.map((item) => `push: skipped: ${item}`));
    const written = writeBundleDir(deviceDir, files).written;
    report.pushed = written;
    report.changed += written;
  }

  if (options.pull || registering) {
    mkdirSync(join(memoryOmc, 'state', 'memory-sync'), { recursive: true });
    atomicWriteFileSync(baseFile(options.projectRoot), `${JSON.stringify(state, null, 2)}\n`);
  }
  report.code = report.rejected.length > 0 ? 2 : 0;
  return report;
}
