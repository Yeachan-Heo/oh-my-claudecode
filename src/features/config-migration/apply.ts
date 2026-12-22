import { randomBytes } from 'crypto';
import { chmodSync, existsSync, readFileSync, rmSync, statSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';

import {
  extractClaudeMcpRegistry,
  findExistingUnifiedMcpRegistryPath,
  getClaudeMcpConfigPath,
  getUnifiedMcpRegistryPath,
  readUnifiedMcpRegistryStrict,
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
const MANIFEST_FILE = 'manifest.json';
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
  /** The plan's side effects, so a run that writes secrets states it in its own output. */
  sideEffects: string[];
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
  /** Permission bits before apply, restored by rollback. Absent or null: the file did not exist, or the mode is not recorded. */
  modeBefore?: number | null;
}

/**
 * The entry before apply, kept for rollback. A project server is the raw JSON .mcp.json held. A user server keeps the
 * registry's entry and the raw ~/.claude.json entry apart, so each goes back to its own file. Null: the file did not hold the name.
 */
interface EntryBefore {
  scope: MigrationScope;
  name: string;
  entry: unknown;
  /** User scope only: the raw ~/.claude.json entry. */
  claudeEntry?: unknown;
}

interface Manifest {
  schemaVersion: number;
  id: string;
  createdAt: string;
  from: MigrationSource;
  scope: MigrationScope;
  servers: ServerRecord[];
  files: FileRecord[];
  /** Hash of the registry file as apply left it, when apply created that file. Null when the file existed before apply. */
  registryCreatedSha256?: string | null;
}

export interface RollbackRefusal {
  target: string;
  name?: string;
  reason: 'changed-since-apply' | 'restore-not-verified';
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

/**
 * A user-scope migration keeps its manifest in the global state directory, next to its entries, so that rollback finds it
 * from any directory. A project-scope migration keeps it in the project's .omc.
 */
function locateManifest(id: string, projectRoot: string): string {
  const global = join(stateDirFor(id), MANIFEST_FILE);
  return existsSync(global) ? global : manifestPathFor(id, projectRoot);
}

function modeOf(path: string): number | null {
  return existsSync(path) ? statSync(path).mode & 0o777 : null;
}

function serverKey(record: { scope: MigrationScope; name: string }): string {
  return `${record.scope}\n${record.name}`;
}

function isWritable(item: MigrationItem, options: ApplyOptions): boolean {
  const hasPayload = item.kind === 'mcp' ? item.entry !== undefined : item.writes !== undefined;
  if (!hasPayload) return false;
  return item.action === 'add'
    || item.action === 'add-import'
    || (item.action === 'conflict' && options.overwrite);
}

/** A server named `__proto__` is never written: the registry readers drop that name, so rollback could not undo it. */
const PROTO_NAME_REASON = 'the name __proto__ is not written: the registry readers do not carry it, so rollback could not undo it';

function isProtoName(item: MigrationItem): boolean {
  return item.kind === 'mcp' && item.name === '__proto__';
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

function beforeEntryOf(entriesBefore: EntryBefore[], scope: MigrationScope, name: string): unknown {
  return entriesBefore.find(entry => entry.scope === scope && entry.name === name)?.entry ?? null;
}

/** The entry under this name, own keys only: a server named `constructor` must not read Object.prototype. */
function ownEntry(registry: UnifiedMcpRegistry | null, name: string): UnifiedMcpRegistryEntry | null {
  return registry && Object.hasOwn(registry, name) ? registry[name] : null;
}

/** The raw mcpServers ~/.claude.json holds, read strictly: an unreadable file throws rather than read as none. */
function readClaudeUserServersRawStrict(): Record<string, unknown> {
  const path = getClaudeMcpConfigPath();
  if (!existsSync(path)) return {};
  const doc = readJsonObjectStrict(path);
  return isRecord(doc.mcpServers) ? doc.mcpServers : {};
}

/** The user-scope entry a name had before apply, as kept for rollback. */
function userBeforeOf(entriesBefore: EntryBefore[], name: string): EntryBefore | undefined {
  return entriesBefore.find(entry => entry.scope === 'user' && entry.name === name);
}

/** Stores an entry as an own key, never through an inherited property. */
function setOwnEntry(registry: Record<string, unknown>, name: string, entry: unknown): void {
  Object.defineProperty(registry, name, { value: entry, enumerable: true, writable: true, configurable: true });
}

/**
 * Writes the plan's items. The order is fixed: read the before state, persist
 * entries and copies before the first target write, write the targets, then
 * write the manifest. Without a manifest there is nothing to roll back, so a
 * failure part-way writes the manifest for what was written, and reports its id.
 */
export function applyMigrationPlan(plan: MigrationPlan, options: ApplyOptions): ApplyResult {
  const id = newMigrationId();
  const stateDir = stateDirFor(id);
  const manifestPath = plan.scope === 'user' ? join(stateDir, MANIFEST_FILE) : manifestPathFor(id, plan.projectRoot);

  const toWrite = plan.items.filter(item => isWritable(item, options) && !isProtoName(item));
  const projectItems = toWrite.filter(item => item.kind === 'mcp' && item.scope === 'project');
  const userItems = toWrite.filter(item => item.kind === 'mcp' && item.scope === 'user');
  const fileItems = toWrite.filter(item => item.kind !== 'mcp');

  // Phase 1: read the before state.
  const entriesBefore: EntryBefore[] = [];
  let projectTarget: {
    path: string;
    before: Buffer | null;
    mode: number | null;
    doc: Record<string, unknown>;
    beforeEntries: UnifiedMcpRegistry;
  } | null = null;
  if (projectItems.length > 0) {
    const path = join(plan.projectRoot, MCP_CONFIG_FILE);
    const before = readBytesOrNull(path);
    const doc = before ? readJsonObjectStrict(path) : {};
    const beforeEntries = extractClaudeMcpRegistry(doc);
    const rawServers: Record<string, unknown> = isRecord(doc.mcpServers) ? doc.mcpServers : {};
    for (const item of projectItems) {
      const name = item.name ?? '';
      entriesBefore.push({ scope: 'project', name, entry: Object.hasOwn(rawServers, name) ? rawServers[name] : null });
    }
    projectTarget = { path, before, mode: modeOf(path), doc, beforeEntries };
  }

  // Without a registry file the registry is empty before apply. The servers ~/.claude.json holds are not registry entries then,
  // so they are neither recorded as such nor left in the registry by rollback. The file read below still derives them, for the write.
  const registryExisted = findExistingUnifiedMcpRegistryPath() !== undefined;
  const userBefore = userItems.length > 0 ? readUnifiedMcpRegistryStrict() : null;
  const registryBeforeOf = (name: string): UnifiedMcpRegistryEntry | null => (registryExisted ? ownEntry(userBefore, name) : null);
  const claudeUserBefore = userItems.length > 0 ? readClaudeUserServersRawStrict() : {};
  for (const item of userItems) {
    const name = item.name ?? '';
    entriesBefore.push({
      scope: 'user',
      name,
      entry: registryBeforeOf(name),
      claudeEntry: Object.hasOwn(claudeUserBefore, name) ? claudeUserBefore[name] : null,
    });
  }

  const fileBefore = new Map<string, Buffer | null>();
  const fileModeBefore = new Map<string, number | null>();
  for (const item of fileItems) {
    for (const write of item.writes ?? []) {
      fileBefore.set(write.path, readBytesOrNull(write.path));
      fileModeBefore.set(write.path, modeOf(write.path));
    }
  }

  // Phase 2: persist what rollback needs before any target changes.
  writeProtectedFile(join(stateDir, ENTRIES_BEFORE_FILE), JSON.stringify(entriesBefore, null, 2));
  let backupIndex = 0;
  const persistBackup = (before: Buffer | null): string | null => {
    if (before === null) return null;
    const relative = `${BACKUP_DIR}/${backupIndex++}`;
    writeProtectedFile(join(stateDir, relative), before);
    return relative;
  };
  const backups = new Map<string, string>();
  const projectBackup = projectTarget ? persistBackup(projectTarget.before) : null;
  if (projectTarget && projectBackup) backups.set(projectTarget.path, projectBackup);
  for (const [path, before] of fileBefore) {
    const relative = persistBackup(before);
    if (relative) backups.set(path, relative);
  }

  // Phase 3: write the targets. A record is added before its write, so a failed write still leaves a record for rollback.
  const servers: ServerRecord[] = [];
  const files: FileRecord[] = [];
  const written: AppliedItem[] = [];
  let createdRegistrySha256: string | null = null;
  const manifestOf = (): Manifest => ({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    id,
    createdAt: new Date().toISOString(),
    from: plan.from,
    scope: plan.scope,
    servers,
    files,
    registryCreatedSha256: createdRegistrySha256,
  });

  try {
    if (projectTarget) {
      const nextServers: Record<string, unknown> = {
        ...(isRecord(projectTarget.doc.mcpServers) ? projectTarget.doc.mcpServers : {}),
      };
      for (const item of projectItems) {
        const name = item.name ?? '';
        setOwnEntry(nextServers, name, item.entry);
        const before = ownEntry(projectTarget.beforeEntries, name);
        servers.push({ name, scope: 'project', sha256Before: before ? sha256Entry(before) : null, sha256After: sha256Entry(item.entry as UnifiedMcpRegistryEntry) });
      }
      atomicWriteJsonSync(projectTarget.path, { ...projectTarget.doc, mcpServers: nextServers });
      // Recorded right after the atomic write and before the mode is set: a failing chmod then still leaves a record for rollback.
      files.push({
        path: projectTarget.path,
        kind: 'mcp-config',
        existedBefore: projectTarget.before !== null,
        sha256Before: projectTarget.before ? sha256Text(projectTarget.before) : null,
        sha256After: sha256Text(readFileSync(projectTarget.path)),
        backup: projectBackup,
        modeBefore: projectTarget.mode,
      });
      if (projectTarget.mode !== null) chmodSync(projectTarget.path, projectTarget.mode);
      for (const item of projectItems) written.push(toApplied(item));
    }

    if (userBefore) {
      const next: UnifiedMcpRegistry = { ...userBefore };
      for (const item of userItems) {
        const name = item.name ?? '';
        setOwnEntry(next, name, item.entry);
        const before = registryBeforeOf(name);
        servers.push({ name, scope: 'user', sha256Before: before ? sha256Entry(before) : null, sha256After: sha256Entry(item.entry as UnifiedMcpRegistryEntry) });
      }
      writeUnifiedMcpRegistry(next);
      // Taken right after the write, before the sync: a sync that fails still leaves the created file recorded for rollback.
      if (!registryExisted) createdRegistrySha256 = sha256Text(readFileSync(getUnifiedMcpRegistryPath()));
      syncUnifiedMcpRegistryTargets({});
      for (const item of userItems) written.push(toApplied(item));
    }

    for (const item of fileItems) {
      for (const write of item.writes ?? []) {
        const before = fileBefore.get(write.path) ?? null;
        const beforeMode = fileModeBefore.get(write.path) ?? null;
        // The source's mode when it has one, else the target's own: a rewritten file keeps the mode it had.
        const mode = write.mode ?? beforeMode ?? undefined;
        atomicWriteFileSync(write.path, write.content);
        // Recorded before the mode is set, as for the project file: a failing chmod leaves the written file in the manifest.
        files.push({
          path: write.path,
          kind: 'file',
          existedBefore: before !== null,
          sha256Before: before ? sha256Text(before) : null,
          sha256After: sha256Text(write.content),
          backup: backups.get(write.path) ?? null,
          modeBefore: beforeMode,
        });
        if (mode !== undefined) chmodSync(write.path, mode);
      }
      written.push(toApplied(item));
    }
  } catch (error) {
    // What was written stays in place. The manifest records it, so rollback can undo it; the id is named in the error.
    try {
      atomicWriteJsonSync(manifestPath, manifestOf());
    } catch {
      // the original failure is the one to report
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message} (migration ${id} is partly applied; undo it with omc migrate --rollback ${id})`);
  }

  // Phase 4: manifest. Names, scopes, hashes and file paths only, never values.
  try {
    atomicWriteJsonSync(manifestPath, manifestOf());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${message} (migration ${id} was applied, but its manifest could not be written)`);
  }

  const skipped = plan.items
    .filter(item => !toWrite.includes(item))
    .map(item => toApplied(item, isProtoName(item) ? PROTO_NAME_REASON : item.reason));

  return { id, manifestPath, written, skipped, sideEffects: plan.sideEffects };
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
    if (typeof file.modeBefore === 'number') chmodSync(file.path, file.modeBefore);
    result.restoredFiles.push(file.path);
    return;
  }
  if (existsSync(file.path)) {
    unlinkSync(file.path);
  }
  result.removedFiles.push(file.path);
}

/**
 * Removes or reverts project servers in .mcp.json, one server at a time, by hash. A server already at its state before apply
 * counts as done (an earlier rollback did it); a server changed since apply is refused and stays in the manifest.
 */
function rollbackProjectServers(
  projectRoot: string,
  records: ServerRecord[],
  entriesBefore: EntryBefore[],
  result: RollbackResult,
  settled: Set<string>,
): void {
  const path = join(projectRoot, MCP_CONFIG_FILE);
  const exists = existsSync(path);
  const doc = exists ? readJsonObjectStrict(path) : {};
  const current = extractClaudeMcpRegistry(doc);
  const nextServers: Record<string, unknown> = { ...(isRecord(doc.mcpServers) ? doc.mcpServers : {}) };
  // Settled only after the write below: a failed write must leave these records in the manifest for a retry.
  const undone: ServerRecord[] = [];

  for (const record of records) {
    const now = ownEntry(current, record.name);
    const hash = now ? sha256Entry(now) : null;
    if (hash === record.sha256After) {
      undone.push(record);
      const before = beforeEntryOf(entriesBefore, 'project', record.name);
      if (before) {
        setOwnEntry(nextServers, record.name, before);
        result.reverted.push(record.name);
      } else {
        delete nextServers[record.name];
        result.removed.push(record.name);
      }
    } else if (hash === record.sha256Before) {
      settled.add(serverKey(record));
    } else {
      result.refused.push({ target: path, name: record.name, reason: 'changed-since-apply' });
    }
  }

  if (undone.length === 0) {
    return;
  }
  const next: Record<string, unknown> = { ...doc };
  if (Object.keys(nextServers).length > 0) {
    next.mcpServers = nextServers;
  } else {
    delete next.mcpServers;
  }
  if (exists || Object.keys(next).length > 0) {
    atomicWriteJsonSync(path, next);
  }
  for (const record of undone) settled.add(serverKey(record));
}

/** Sets one server's raw ~/.claude.json entry back to what it was before apply, or removes it. Other keys are kept. */
function restoreClaudeUserEntry(name: string, target: unknown): void {
  const path = getClaudeMcpConfigPath();
  const doc = existsSync(path) ? readJsonObjectStrict(path) : {};
  const servers: Record<string, unknown> = isRecord(doc.mcpServers) ? { ...doc.mcpServers } : {};
  const current = Object.hasOwn(servers, name) ? servers[name] : null;
  if (JSON.stringify(current) === JSON.stringify(target)) return;
  if (target === null) {
    delete servers[name];
  } else {
    setOwnEntry(servers, name, target);
  }
  const next: Record<string, unknown> = { ...doc };
  if (Object.keys(servers).length > 0) {
    next.mcpServers = servers;
  } else {
    delete next.mcpServers;
  }
  atomicWriteJsonSync(path, next);
}

/** The outcome of putting one user record's ~/.claude.json entry back: unchanged when it already held the pre-apply value. */
type ClaudeRestore = 'unchanged' | 'restored' | 'refused';

/**
 * Puts one server's raw ~/.claude.json entry back to its value before apply. The file is written only while it holds what
 * apply wrote or what the pre-apply registry derives; anything else is refused. The value is read back after the write, so a
 * restore that did not land is refused too.
 */
function restoreUserClaudeEntry(record: ServerRecord, claudeBefore: unknown, result: RollbackResult): ClaudeRestore {
  const target = getClaudeMcpConfigPath();
  const raw = readClaudeUserServersRawStrict();
  const current = Object.hasOwn(raw, record.name) ? raw[record.name] : null;
  if (JSON.stringify(current) === JSON.stringify(claudeBefore)) return 'unchanged';
  const now = ownEntry(extractClaudeMcpRegistry({ mcpServers: raw }), record.name);
  const hash = now ? sha256Entry(now) : null;
  if (hash !== record.sha256After && hash !== record.sha256Before) {
    result.refused.push({ target, name: record.name, reason: 'changed-since-apply' });
    return 'refused';
  }
  restoreClaudeUserEntry(record.name, claudeBefore);
  const back = readClaudeUserServersRawStrict();
  const landed = Object.hasOwn(back, record.name) ? back[record.name] : null;
  if (JSON.stringify(landed) !== JSON.stringify(claudeBefore)) {
    result.refused.push({ target, name: record.name, reason: 'restore-not-verified' });
    return 'refused';
  }
  return 'restored';
}

/**
 * Settles one user record once its ~/.claude.json entry is back. A record whose restore was refused stays in the manifest.
 * `undone` is set when the registry entry was undone by this rollback, so the record is reported even if ~/.claude.json
 * already held the pre-apply value.
 */
function settleUserRecord(
  record: ServerRecord,
  entriesBefore: EntryBefore[],
  result: RollbackResult,
  settled: Set<string>,
  undone: boolean,
): void {
  const before = userBeforeOf(entriesBefore, record.name);
  const restore = restoreUserClaudeEntry(record, before?.claudeEntry ?? null, result);
  if (restore === 'refused') return;
  if (undone || restore === 'restored') {
    if ((before?.entry ?? null) !== null || (before?.claudeEntry ?? null) !== null) {
      result.reverted.push(record.name);
    } else {
      result.removed.push(record.name);
    }
  }
  settled.add(serverKey(record));
}

/**
 * Undoes the user-scope records. The registry entry goes back to its pre-apply value or is removed; each server's raw
 * ~/.claude.json entry is put back as it was before apply. A record whose registry entry is already at its pre-apply value
 * is settled once its ~/.claude.json entry is back, so a rollback that failed part-way can be retried. When apply created the
 * registry file and nothing has written it since, the file goes away, which is its state before apply.
 */
function rollbackUserServers(
  records: ServerRecord[],
  entriesBefore: EntryBefore[],
  result: RollbackResult,
  settled: Set<string>,
  createdRegistrySha256: string | null,
): void {
  const registryPath = getUnifiedMcpRegistryPath();
  if (
    createdRegistrySha256 !== null
    && existsSync(registryPath)
    && sha256Text(readFileSync(registryPath)) === createdRegistrySha256
  ) {
    for (const record of records) settleUserRecord(record, entriesBefore, result, settled, true);
    if (records.every(record => settled.has(serverKey(record)))) rmSync(registryPath, { force: true });
    return;
  }

  const registry = readUnifiedMcpRegistryStrict();
  const next: UnifiedMcpRegistry = { ...registry };
  const undone: ServerRecord[] = [];
  const atBefore: ServerRecord[] = [];

  for (const record of records) {
    const now = ownEntry(registry, record.name);
    const hash = now ? sha256Entry(now) : null;
    if (hash === record.sha256After) {
      undone.push(record);
      const registryBefore = userBeforeOf(entriesBefore, record.name)?.entry ?? null;
      if (registryBefore !== null) {
        setOwnEntry(next, record.name, registryBefore);
      } else {
        delete next[record.name];
      }
    } else if (hash === record.sha256Before) {
      atBefore.push(record);
    } else {
      result.refused.push({ target: 'mcp-registry', name: record.name, reason: 'changed-since-apply' });
    }
  }

  if (undone.length > 0) {
    writeUnifiedMcpRegistry(next);
    syncUnifiedMcpRegistryTargets({});
  }
  for (const record of undone) settleUserRecord(record, entriesBefore, result, settled, true);
  for (const record of atBefore) settleUserRecord(record, entriesBefore, result, settled, false);
}

/**
 * Undoes one apply. A file whose bytes still match what apply wrote is restored
 * exactly. A server whose entry still matches its recorded hash is removed or
 * reverted. Anything changed since apply is refused and named; its record stays
 * in the manifest so a later rollback can retry it. A rollback that fails part-way
 * rewrites the manifest with the records it did not settle, so a retry is correct.
 */
export function rollbackMigration(id: string, projectRoot: string): RollbackResult {
  assertMigrationId(id);
  const manifestPath = locateManifest(id, projectRoot);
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
  const settledFiles = new Set<string>();
  const settledServers = new Set<string>();

  // Writes the manifest with the records that are not settled yet, or removes the migration when none are left.
  const persistRemaining = (): void => {
    const remaining: Manifest = {
      ...manifest,
      files: manifest.files.filter(file => !settledFiles.has(file.path)),
      servers: manifest.servers.filter(server => !settledServers.has(serverKey(server))),
    };
    if (remaining.files.length === 0 && remaining.servers.length === 0) {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(dirname(manifestPath), { recursive: true, force: true });
    } else {
      atomicWriteJsonSync(manifestPath, remaining);
    }
  };

  try {
    const mcpFile = manifest.files.find(file => file.kind === 'mcp-config');
    const mcpNow = mcpFile ? readBytesOrNull(mcpFile.path) : null;
    const mcpHash = mcpNow ? sha256Text(mcpNow) : null;
    const mcpFileUnchanged = mcpFile !== undefined && mcpHash === mcpFile.sha256After;

    for (const file of manifest.files) {
      if (file.kind === 'mcp-config') {
        // Unchanged: the whole file is restored, and so are its servers. Changed: its servers are checked one by one below.
        if (mcpFileUnchanged) {
          restoreFile(file, stateDir, result);
          for (const server of manifest.servers.filter(item => item.scope === 'project')) settledServers.add(serverKey(server));
          settledFiles.add(file.path);
        }
        continue;
      }
      const now = readBytesOrNull(file.path);
      const hash = now ? sha256Text(now) : null;
      if (hash === file.sha256After) {
        restoreFile(file, stateDir, result);
        settledFiles.add(file.path);
      } else if (hash === file.sha256Before) {
        settledFiles.add(file.path);
      } else {
        result.refused.push({ target: file.path, name: basename(file.path), reason: 'changed-since-apply' });
      }
    }

    const projectRecords = manifest.servers.filter(server => server.scope === 'project');
    if (!mcpFileUnchanged && projectRecords.length > 0) {
      rollbackProjectServers(projectRoot, projectRecords, entriesBefore, result, settledServers);
    }
    // A changed .mcp.json leaves the manifest only after its servers are rolled back, so a failure there keeps its record for a retry.
    if (mcpFile && !mcpFileUnchanged) {
      settledFiles.add(mcpFile.path);
    }

    const userRecords = manifest.servers.filter(server => server.scope === 'user');
    if (userRecords.length > 0) {
      rollbackUserServers(userRecords, entriesBefore, result, settledServers, manifest.registryCreatedSha256 ?? null);
    }
  } catch (error) {
    try {
      persistRemaining();
    } catch {
      // the original failure is the one to report
    }
    throw error;
  }

  persistRemaining();
  return result;
}
