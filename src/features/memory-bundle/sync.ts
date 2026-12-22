/**
 * Synchronisation of the memory sets of several devices through a folder the user syncs with their own tool (Syncthing, Dropbox, git).
 * A device pushes its bundle to `<folder>/<device id>/` and pulls the bundles of the other devices.
 *
 * The version of each element at the last sync is kept (a digest of its masked body and meta). An element that changed on one side
 * only takes that side's version. An element that changed on both sides is a conflict: the strictly newer `updated` time wins, and a
 * tie keeps the local version. The losing version is written to `state/memory-sync/conflicts/`. Deletions are not propagated. A damaged
 * bundle (a critical lint issue) and a bundle that fails to import are rejected; the other devices still import.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  elementsOf,
  isConceptPath,
  readBundleDir,
  refreshBundleIndex,
  renderConcept,
  versionOf,
  writeBundleDir,
} from './bundle.js';
import { buildMemoryBundle, collectElements, maskElement } from './collect.js';
import { importMemoryBundle } from './import.js';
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
 * The random id of this device, created once under the state root and bound to the host it was made on. A project copied to another
 * host (with its state folder) gets a new id there, so the two devices do not share one folder.
 */
export function deviceIdOf(projectRoot: string): DeviceIdentity {
  const host = hostname();
  const stateDir = join(getOmcRoot(projectRoot), 'state');
  const file = join(stateDir, 'device-id');
  let warning: string | undefined;
  if (existsSync(file)) {
    const [id = '', recordedHost = ''] = readFileSync(file, 'utf8').split('\n');
    if (id.trim() !== '' && recordedHost.trim() === host) return { id: id.trim() };
    warning = `the device id was made on host "${recordedHost.trim() || 'unknown'}", not on this host "${host}"; a new device id is made`;
  }
  const id = randomUUID();
  mkdirSync(stateDir, { recursive: true });
  atomicWriteFileSync(file, `${id}\n${host}\n`);
  return { id, warning };
}

/** The elements of the incoming bundle that both sides changed, and what is kept. */
interface ConflictPlan {
  /** Incoming concept paths to leave out of this import: the local version is kept. */
  dropped: Set<string>;
  /** Conflict copies to keep, as file name and text. */
  copies: Array<{ name: string; text: string }>;
}

/** The version of each element at the last sync, by `kind:id`: the digest of its masked body and meta. */
type SyncBase = Record<string, string>;

const CONFLICT_KINDS = new Set(['note', 'directive', 'wiki', 'skill', 'notepad']);

function baseFile(projectRoot: string): string {
  return join(getOmcRoot(projectRoot), 'state', 'memory-sync', 'base.json');
}

function readBase(projectRoot: string): SyncBase {
  const file = baseFile(projectRoot);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as SyncBase;
  } catch {
    return {};
  }
}

/** The version of every local element of a conflict kind now. Written after a sync: the state the sync left. */
async function currentBase(projectRoot: string): Promise<SyncBase> {
  const base: SyncBase = {};
  for (const element of await collectElements(projectRoot, { events: false })) {
    if (CONFLICT_KINDS.has(element.kind)) base[`${element.kind}:${element.id}`] = versionOf(element);
  }
  return base;
}

function safeName(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80);
}

/** Compares each incoming element with the local one of the same kind and id, against the version of the last sync. */
async function planConflicts(projectRoot: string, incoming: Map<string, string>, device: string, now: Date, base: SyncBase): Promise<ConflictPlan> {
  const plan: ConflictPlan = { dropped: new Set(), copies: [] };
  // The local elements unmasked: a conflict copy keeps the local text as it is. The comparisons use the masked form.
  const local = new Map((await collectElements(projectRoot, { masked: false, events: false })).map((element) => [`${element.kind}:${element.id}`, element] as const));
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  for (const path of [...incoming.keys()].filter(isConceptPath)) {
    const [element] = elementsOf(new Map([[path, incoming.get(path) ?? '']]));
    if (!CONFLICT_KINDS.has(element.kind)) continue;
    const key = `${element.kind}:${element.id}`;
    const raw = local.get(key);
    if (!raw) continue; // new here: the import creates it
    const live = maskElement(raw);
    const liveVersion = versionOf(live);
    const incomingVersion = versionOf(element);
    if (liveVersion === incomingVersion) continue; // the same once masked: nothing to take and nothing to keep
    const seen = base[key];
    const incomingChanged = seen === undefined || incomingVersion !== seen;
    const localChanged = seen === undefined || liveVersion !== seen;
    if (!incomingChanged) {
      plan.dropped.add(path); // only the local side changed since the last sync
      continue;
    }
    if (!localChanged) continue; // only the incoming side changed: take it
    // Both sides changed. The incoming version wins only when it is strictly newer; a tie or an unreadable time keeps the local one.
    if (Date.parse(element.updated) > Date.parse(live.updated)) {
      plan.copies.push({ name: `${stamp}-local-${safeName(raw.kind)}-${safeName(raw.id)}.md`, text: renderConcept(raw, device, now.toISOString()) });
    } else {
      plan.dropped.add(path);
      plan.copies.push({ name: `${stamp}-${safeName(device)}-${safeName(element.kind)}-${safeName(element.id)}.md`, text: incoming.get(path) ?? '' });
    }
  }
  return plan;
}

/** Synchronises with the shared folder. Pulls first, so the push carries what was pulled. */
export async function syncMemory(options: SyncOptions): Promise<SyncReport> {
  const now = options.now ?? new Date();
  const omcRoot = getOmcRoot(options.projectRoot);
  const identity = deviceIdOf(options.projectRoot);
  const device = identity.id;
  const shared = resolve(options.dir);
  mkdirSync(shared, { recursive: true });
  const report: SyncReport = { changed: 0, pulled: [], rejected: [], pushed: 0, warnings: identity.warning ? [identity.warning] : [], code: 0 };
  const conflictDir = join(omcRoot, 'state', 'memory-sync', 'conflicts');

  if (options.pull) {
    const base = readBase(options.projectRoot);
    for (const entry of readdirSync(shared).sort()) {
      const path = join(shared, entry);
      // Hidden entries are not devices: a sync folder holds tool state such as .git or .stfolder.
      if (entry.startsWith('.') || entry === device || !statSync(path).isDirectory()) continue;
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
      try {
        const plan = await planConflicts(options.projectRoot, incoming, entry, now, base);
        const kept = new Map(incoming);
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
    const files = await buildMemoryBundle({ projectRoot: options.projectRoot, bundleId: device, now });
    const written = writeBundleDir(join(shared, device), files).written;
    report.pushed = written;
    report.changed += written;
  }

  if (options.pull || options.push) {
    mkdirSync(join(omcRoot, 'state', 'memory-sync'), { recursive: true });
    atomicWriteFileSync(baseFile(options.projectRoot), `${JSON.stringify(await currentBase(options.projectRoot), null, 2)}\n`);
  }
  report.code = report.rejected.length > 0 ? 2 : 0;
  return report;
}
