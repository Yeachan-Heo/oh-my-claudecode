/**
 * Synchronisation of the memory sets of several devices through a folder the user syncs with their own tool (Syncthing, Dropbox, git).
 * A device pushes its bundle to `<folder>/<device id>/` and pulls the bundles of the other devices. An element that both sides changed
 * keeps the version with the later `updated` time; the other version is written to `state/memory-sync/conflicts/`. Deletions are not
 * propagated. A damaged bundle (a critical lint issue) is rejected and the others still import.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import {
  elementsOf,
  isConceptPath,
  parseDocument,
  readBundleDir,
  refreshBundleIndex,
  renderConcept,
  sha256,
  writeBundleDir,
} from './bundle.js';
import { buildMemoryBundle, collectElements } from './collect.js';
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
  /** 0 when every bundle was accepted, 2 when one was rejected. */
  code: 0 | 2;
}

/** The random id of this device, created once under the state root. */
export function deviceIdOf(projectRoot: string): string {
  const file = join(getOmcRoot(projectRoot), 'state', 'device-id');
  if (existsSync(file)) {
    const id = readFileSync(file, 'utf8').trim();
    if (id !== '') return id;
  }
  const id = randomUUID();
  mkdirSync(join(getOmcRoot(projectRoot), 'state'), { recursive: true });
  atomicWriteFileSync(file, `${id}\n`);
  return id;
}

/** The elements of the incoming bundle that both sides changed, and the version each side keeps. */
interface ConflictPlan {
  /** Incoming concept paths to leave out of this import (the local version is newer). */
  dropped: Set<string>;
  /** Conflict copies to keep, as file name and text. */
  copies: Array<{ name: string; text: string }>;
}

const CONFLICT_KINDS = new Set(['note', 'directive', 'wiki', 'skill', 'notepad']);

function safeName(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80);
}

/** Compares each incoming element with the local one of the same kind and id. */
async function planConflicts(projectRoot: string, incoming: Map<string, string>, device: string, now: Date): Promise<ConflictPlan> {
  const plan: ConflictPlan = { dropped: new Set(), copies: [] };
  const local = new Map((await collectElements(projectRoot)).map((element) => [`${element.kind}:${element.id}`, element] as const));
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  for (const path of [...incoming.keys()].filter(isConceptPath)) {
    const [element] = elementsOf(new Map([[path, incoming.get(path) ?? '']]));
    if (!CONFLICT_KINDS.has(element.kind)) continue;
    const live = local.get(`${element.kind}:${element.id}`);
    if (!live || sha256(live.body) === sha256(element.body)) continue;
    const name = `${stamp}-${safeName(device)}-${element.kind}-${safeName(element.id)}.md`;
    if (Date.parse(live.updated) > Date.parse(element.updated)) {
      plan.dropped.add(path);
      plan.copies.push({ name, text: incoming.get(path) ?? '' });
    } else {
      const localText = renderConcept(live, device, now.toISOString());
      plan.copies.push({ name: `${stamp}-local-${safeName(live.kind)}-${safeName(live.id)}.md`, text: localText });
    }
  }
  return plan;
}

/** Synchronises with the shared folder. Pulls first, so the push carries what was pulled. */
export async function syncMemory(options: SyncOptions): Promise<SyncReport> {
  const now = options.now ?? new Date();
  const omcRoot = getOmcRoot(options.projectRoot);
  const device = deviceIdOf(options.projectRoot);
  const shared = resolve(options.dir);
  mkdirSync(shared, { recursive: true });
  const report: SyncReport = { changed: 0, pulled: [], rejected: [], pushed: 0, code: 0 };
  const conflictDir = join(omcRoot, 'state', 'memory-sync', 'conflicts');

  if (options.pull) {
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
      const plan = await planConflicts(options.projectRoot, incoming, entry, now);
      const kept = new Map(incoming);
      for (const path of plan.dropped) kept.delete(path);
      if (plan.dropped.size > 0) {
        const root = kept.get('index.md');
        if (root !== undefined) refreshBundleIndex(kept, { bundleId: String(parseDocument(root).data.bundle_id) });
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
      report.pulled.push({ device: entry, written: result.written, unchanged: result.unchanged, conflicts: plan.copies.length });
      report.changed += result.written + plan.copies.length;
    }
  }

  if (options.push) {
    const files = await buildMemoryBundle({ projectRoot: options.projectRoot, bundleId: device, now });
    const written = writeBundleDir(join(shared, device), files).written;
    report.pushed = written;
    report.changed += written;
  }
  report.code = report.rejected.length > 0 ? 2 : 0;
  return report;
}
