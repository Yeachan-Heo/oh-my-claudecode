import { randomBytes } from 'crypto';
import { existsSync, readFileSync, rmSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';

import {
  extractClaudeMcpRegistry,
  readUnifiedMcpRegistry,
  syncUnifiedMcpRegistryTargets,
  writeUnifiedMcpRegistry,
  type UnifiedMcpRegistry,
  type UnifiedMcpRegistryEntry,
} from '../../installer/mcp-registry.js';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { isRecord, readBytesOrNull, readJsonObjectStrict, writeProtectedFile } from './files.js';
import { sha256Entry, sha256Text } from './hash.js';
import type {
  MigrationAction,
  MigrationItem,
  MigrationKind,
  MigrationPlan,
  MigrationScope,
  MigrationSource,
} from './types.js';

const MANIFEST_SCHEMA_VERSION = 1;
const ENTRIES_BEFORE_FILE = 'entries-before.json';
const MCP_CONFIG_FILE = '.mcp.json';
const BACKUP_DIR = 'files';
const ID_PATTERN = /^[A-Za-z0-9-]+$/;

export interface ApplyOptions {
  overwrite: boolean;
}

export interface AppliedItem {
  kind: MigrationKind;
  name?: string;
  action: MigrationAction;
  target?: string;
  reason?: string;
}

export interface ApplyResult {
  id: string;
  manifestPath: string;
  written: AppliedItem[];
  skipped: AppliedItem[];
}

interface ServerRecord {
  name: string;
  scope: MigrationScope;
  sha256Before: string | null;
  sha256After: string;
}

interface FileRecord {
  path: string;
  kind: 'mcp-config' | 'file';
  existedBefore: boolean;
  sha256Before: string | null;
  sha256After: string;
  /** Copy of the file before apply, relative to the state directory. Null when the file did not exist. */
  backup: string | null;
}

interface EntryBefore {
  scope: MigrationScope;
  name: string;
  entry: UnifiedMcpRegistryEntry | null;
}

interface Manifest {
  schemaVersion: number;
  id: string;
  createdAt: string;
  from: MigrationSource;
  scope: MigrationScope;
  servers: ServerRecord[];
  files: FileRecord[];
}

export interface RollbackRefusal {
  target: string;
  name?: string;
  reason: 'changed-since-apply';
}

export interface RollbackResult {
  id: string;
  /** Server names removed from their target. */
  removed: string[];
  /** Server names put back to the entry they had before apply. */
  reverted: string[];
  restoredFiles: string[];
  removedFiles: string[];
  refused: RollbackRefusal[];
}

function newMigrationId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '');
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

function assertMigrationId(id: string): void {
  if (!ID_PATTERN.test(id)) {
    throw new Error(`Invalid migration id: ${id}`);
  }
}

function manifestPathFor(id: string, projectRoot: string): string {
  return resolveOmcPath(`migrations/${id}/manifest.json`, projectRoot);
}

function stateDirFor(id: string): string {
  return getGlobalOmcStatePath('migrations', id);
}

function isWritable(item: MigrationItem, options: ApplyOptions): boolean {
  const hasPayload = item.kind === 'mcp' ? item.entry !== undefined : item.writes !== undefined;
  if (!hasPayload) return false;
  return item.action === 'add'
    || item.action === 'add-import'
    || (item.action === 'conflict' && options.overwrite);
}

function toApplied(item: MigrationItem, reason?: string): AppliedItem {
  return {
    kind: item.kind,
    ...(item.name !== undefined ? { name: item.name } : {}),
    action: item.action,
    ...(item.target !== undefined ? { target: item.target } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

function beforeEntryOf(entriesBefore: EntryBefore[], scope: MigrationScope, name: string): UnifiedMcpRegistryEntry | null {
  return entriesBefore.find(entry => entry.scope === scope && entry.name === name)?.entry ?? null;
}

/**
 * Writes the plan's items. The order is fixed: read the before state, persist
 * entries and copies before the first target write, write the targets, then
 * write the manifest. Without a manifest there is nothing to roll back.
 */
export function applyMigrationPlan(plan: MigrationPlan, options: ApplyOptions): ApplyResult {
  const id = newMigrationId();
  const stateDir = stateDirFor(id);
  const manifestPath = manifestPathFor(id, plan.projectRoot);

  const toWrite = plan.items.filter(item => isWritable(item, options));
  const projectItems = toWrite.filter(item => item.kind === 'mcp' && item.scope === 'project');
  const userItems = toWrite.filter(item => item.kind === 'mcp' && item.scope === 'user');
  const fileItems = toWrite.filter(item => item.kind !== 'mcp');

  // Phase 1: read the before state.
  const entriesBefore: EntryBefore[] = [];
  let projectTarget: {
    path: string;
    before: Buffer | null;
    doc: Record<string, unknown>;
    beforeEntries: UnifiedMcpRegistry;
  } | null = null;
  if (projectItems.length > 0) {
    const path = join(plan.projectRoot, MCP_CONFIG_FILE);
    const before = readBytesOrNull(path);
    const doc = before ? readJsonObjectStrict(path) : {};
    const beforeEntries = extractClaudeMcpRegistry(doc);
    for (const item of projectItems) {
      entriesBefore.push({ scope: 'project', name: item.name ?? '', entry: beforeEntries[item.name ?? ''] ?? null });
    }
    projectTarget = { path, before, doc, beforeEntries };
  }

  const userBefore = userItems.length > 0 ? readUnifiedMcpRegistry() : null;
  for (const item of userItems) {
    entriesBefore.push({ scope: 'user', name: item.name ?? '', entry: userBefore?.[item.name ?? ''] ?? null });
  }

  const fileBefore = new Map<string, Buffer | null>();
  for (const item of fileItems) {
    for (const write of item.writes ?? []) {
      fileBefore.set(write.path, readBytesOrNull(write.path));
    }
  }

  // Phase 2: persist what rollback needs before any target changes.
  writeProtectedFile(join(stateDir, ENTRIES_BEFORE_FILE), JSON.stringify(entriesBefore, null, 2));
  let backupIndex = 0;
  const nextBackup = (): string => `${BACKUP_DIR}/${backupIndex++}`;
  const backups = new Map<string, string>();
  const persistBackup = (path: string, before: Buffer | null): string | null => {
    if (before === null) return null;
    const relative = nextBackup();
    writeProtectedFile(join(stateDir, relative), before);
    backups.set(path, relative);
    return relative;
  };
  const projectBackup = projectTarget ? persistBackup(projectTarget.path, projectTarget.before) : null;
  for (const [path, before] of fileBefore) {
    persistBackup(path, before);
  }

  // Phase 3: write the targets.
  const servers: ServerRecord[] = [];
  const files: FileRecord[] = [];
  const written: AppliedItem[] = [];

  if (projectTarget) {
    const nextServers: Record<string, unknown> = {
      ...(isRecord(projectTarget.doc.mcpServers) ? projectTarget.doc.mcpServers : {}),
    };
    for (const item of projectItems) {
      nextServers[item.name ?? ''] = item.entry;
    }
    atomicWriteJsonSync(projectTarget.path, { ...projectTarget.doc, mcpServers: nextServers });
    files.push({
      path: projectTarget.path,
      kind: 'mcp-config',
      existedBefore: projectTarget.before !== null,
      sha256Before: projectTarget.before ? sha256Text(projectTarget.before) : null,
      sha256After: sha256Text(readFileSync(projectTarget.path)),
      backup: projectBackup,
    });
    for (const item of projectItems) {
      const name = item.name ?? '';
      const before = projectTarget.beforeEntries[name];
      servers.push({
        name,
        scope: 'project',
        sha256Before: before ? sha256Entry(before) : null,
        sha256After: sha256Entry(item.entry),
      });
      written.push(toApplied(item));
    }
  }

  if (userBefore) {
    const next: UnifiedMcpRegistry = { ...userBefore };
    for (const item of userItems) {
      next[item.name ?? ''] = item.entry as UnifiedMcpRegistryEntry;
    }
    writeUnifiedMcpRegistry(next);
    syncUnifiedMcpRegistryTargets({});
    for (const item of userItems) {
      const name = item.name ?? '';
      const before = userBefore[name];
      servers.push({
        name,
        scope: 'user',
        sha256Before: before ? sha256Entry(before) : null,
        sha256After: sha256Entry(item.entry),
      });
      written.push(toApplied(item));
    }
  }

  for (const item of fileItems) {
    for (const write of item.writes ?? []) {
      const before = fileBefore.get(write.path) ?? null;
      atomicWriteFileSync(write.path, write.content);
      files.push({
        path: write.path,
        kind: 'file',
        existedBefore: before !== null,
        sha256Before: before ? sha256Text(before) : null,
        sha256After: sha256Text(write.content),
        backup: backups.get(write.path) ?? null,
      });
    }
    written.push(toApplied(item));
  }

  // Phase 4: manifest. Names, scopes, hashes and file paths only, never values.
  const manifest: Manifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    id,
    createdAt: new Date().toISOString(),
    from: plan.from,
    scope: plan.scope,
    servers,
    files,
  };
  atomicWriteJsonSync(manifestPath, manifest);

  const skipped = plan.items
    .filter(item => !toWrite.includes(item))
    .map(item => toApplied(item, item.reason));

  return { id, manifestPath, written, skipped };
}

function readManifest(manifestPath: string, id: string): Manifest {
  const manifest = readJsonObjectStrict(manifestPath) as unknown as Manifest;
  if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION || manifest.id !== id) {
    throw new Error(`Unsupported migration manifest: ${manifestPath}`);
  }
  return manifest;
}

function restoreFile(file: FileRecord, stateDir: string, result: RollbackResult): void {
  if (file.existedBefore && file.backup) {
    atomicWriteFileSync(file.path, readFileSync(join(stateDir, file.backup)));
    result.restoredFiles.push(file.path);
    return;
  }
  if (existsSync(file.path)) {
    unlinkSync(file.path);
  }
  result.removedFiles.push(file.path);
}

/** Removes or reverts project servers in .mcp.json, one server at a time, by hash. */
function rollbackProjectServers(
  projectRoot: string,
  records: ServerRecord[],
  entriesBefore: EntryBefore[],
  result: RollbackResult,
  remaining: ServerRecord[],
): void {
  const path = join(projectRoot, MCP_CONFIG_FILE);
  const exists = existsSync(path);
  const doc = exists ? readJsonObjectStrict(path) : {};
  const current = extractClaudeMcpRegistry(doc);
  const nextServers: Record<string, unknown> = { ...(isRecord(doc.mcpServers) ? doc.mcpServers : {}) };
  let changed = false;

  for (const record of records) {
    const now = current[record.name];
    if ((now ? sha256Entry(now) : null) !== record.sha256After) {
      remaining.push(record);
      result.refused.push({ target: path, name: record.name, reason: 'changed-since-apply' });
      continue;
    }
    changed = true;
    const before = beforeEntryOf(entriesBefore, 'project', record.name);
    if (before) {
      nextServers[record.name] = before;
      result.reverted.push(record.name);
    } else {
      delete nextServers[record.name];
      result.removed.push(record.name);
    }
  }

  if (!changed) {
    return;
  }
  const next: Record<string, unknown> = { ...doc };
  if (Object.keys(nextServers).length > 0) {
    next.mcpServers = nextServers;
  } else {
    delete next.mcpServers;
  }
  if (!exists && Object.keys(next).length === 0) {
    return;
  }
  atomicWriteJsonSync(path, next);
}

function rollbackUserServers(
  records: ServerRecord[],
  entriesBefore: EntryBefore[],
  result: RollbackResult,
  remaining: ServerRecord[],
): void {
  const registry = readUnifiedMcpRegistry();
  const next: UnifiedMcpRegistry = { ...registry };
  let changed = false;

  for (const record of records) {
    const now = registry[record.name];
    if ((now ? sha256Entry(now) : null) !== record.sha256After) {
      remaining.push(record);
      result.refused.push({ target: 'mcp-registry', name: record.name, reason: 'changed-since-apply' });
      continue;
    }
    changed = true;
    const before = beforeEntryOf(entriesBefore, 'user', record.name);
    if (before) {
      next[record.name] = before;
      result.reverted.push(record.name);
    } else {
      delete next[record.name];
      result.removed.push(record.name);
    }
  }

  if (changed) {
    writeUnifiedMcpRegistry(next);
    syncUnifiedMcpRegistryTargets({});
  }
}

/**
 * Undoes one apply. A file whose bytes still match what apply wrote is restored
 * exactly. A server whose entry still matches its recorded hash is removed or
 * reverted. Anything changed since apply is refused and named; its record stays
 * in the manifest so a later rollback can retry it.
 */
export function rollbackMigration(id: string, projectRoot: string): RollbackResult {
  assertMigrationId(id);
  const manifestPath = manifestPathFor(id, projectRoot);
  if (!existsSync(manifestPath)) {
    throw new Error(`No migration ${id} under ${projectRoot}`);
  }
  const manifest = readManifest(manifestPath, id);
  const stateDir = stateDirFor(id);
  const entriesBefore = JSON.parse(readFileSync(join(stateDir, ENTRIES_BEFORE_FILE), 'utf-8')) as EntryBefore[];

  const result: RollbackResult = {
    id,
    removed: [],
    reverted: [],
    restoredFiles: [],
    removedFiles: [],
    refused: [],
  };
  const remainingFiles: FileRecord[] = [];
  const remainingServers: ServerRecord[] = [];

  const mcpFile = manifest.files.find(file => file.kind === 'mcp-config');
  const mcpNow = mcpFile ? readBytesOrNull(mcpFile.path) : null;
  const mcpFileUnchanged = mcpFile !== undefined && (mcpNow ? sha256Text(mcpNow) : null) === mcpFile.sha256After;

  for (const file of manifest.files) {
    if (file.kind === 'mcp-config') {
      // Unchanged: the whole file is restored below. Changed: its servers are checked one by one.
      if (mcpFileUnchanged) {
        restoreFile(file, stateDir, result);
      }
      continue;
    }
    const now = readBytesOrNull(file.path);
    if ((now ? sha256Text(now) : null) === file.sha256After) {
      restoreFile(file, stateDir, result);
    } else {
      remainingFiles.push(file);
      result.refused.push({ target: file.path, name: basename(file.path), reason: 'changed-since-apply' });
    }
  }

  const projectRecords = manifest.servers.filter(server => server.scope === 'project');
  if (!mcpFileUnchanged && projectRecords.length > 0) {
    rollbackProjectServers(projectRoot, projectRecords, entriesBefore, result, remainingServers);
  }

  const userRecords = manifest.servers.filter(server => server.scope === 'user');
  if (userRecords.length > 0) {
    rollbackUserServers(userRecords, entriesBefore, result, remainingServers);
  }

  if (remainingServers.length === 0 && remainingFiles.length === 0) {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(dirname(manifestPath), { recursive: true, force: true });
  } else {
    atomicWriteJsonSync(manifestPath, { ...manifest, servers: remainingServers, files: remainingFiles });
  }

  return result;
}
