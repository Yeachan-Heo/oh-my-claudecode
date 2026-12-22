import { randomBytes } from 'crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';

import {
  extractClaudeMcpRegistry,
  findExistingUnifiedMcpRegistryPath,
  getClaudeMcpConfigPath,
  getCodexConfigPath,
  getUnifiedMcpRegistryPath,
  getUnifiedMcpRegistryStatePath,
  readUnifiedMcpRegistryStrict,
  syncCodexConfigToml,
  syncUnifiedMcpRegistryTargets,
  writeUnifiedMcpRegistry,
  type UnifiedMcpRegistry,
  type UnifiedMcpRegistryEntry,
} from '../../installer/mcp-registry.js';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { isRecord, readBytesOrNull, readJsonObjectStrict, writeProtectedFile } from './files.js';
import { canonicalJson, sha256Entry, sha256Text } from './hash.js';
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
const USER_BEFORE_FILE = 'user-before.json';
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
 * The project server before apply, kept for rollback: the raw JSON .mcp.json held, or null when the file did not hold the name.
 */
interface EntryBefore {
  scope: MigrationScope;
  name: string;
  entry: unknown;
}

/**
 * The user-scope targets before apply, kept for rollback in user-before.json. File contents are base64 so their bytes come back
 * exactly; null when the file did not exist. claudeServers is the raw mcpServers object of ~/.claude.json.
 */
interface UserBefore {
  registry: string | null;
  registryState: string | null;
  codex: string | null;
  claudeServers: Record<string, unknown>;
}

/**
 * The user-scope targets as apply left them, by hash. claudeServers maps each name in ~/.claude.json to the hash of its raw
 * entry; null when that file could not be read after the sync.
 */
interface UserAfter {
  registry: string | null;
  registryState: string | null;
  codex: string | null;
  claudeServers: Record<string, string> | null;
}

interface Manifest {
  schemaVersion: number;
  id: string;
  createdAt: string;
  from: MigrationSource;
  scope: MigrationScope;
  servers: ServerRecord[];
  files: FileRecord[];
  /** User scope only: the user-scope targets as apply left them. Rollback compares the current state against it. */
  userAfter?: UserAfter;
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

/** The value under this name, own keys only, or null when the object has no such key. */
function ownValue(record: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(record, name) ? record[name] : null;
}

/** The raw mcpServers ~/.claude.json holds, read strictly: an unreadable file throws rather than read as none. */
function readClaudeUserServersRawStrict(): Record<string, unknown> {
  const path = getClaudeMcpConfigPath();
  if (!existsSync(path)) return {};
  const doc = readJsonObjectStrict(path);
  return isRecord(doc.mcpServers) ? doc.mcpServers : {};
}

/** Stores an entry as an own key, never through an inherited property. */
function setOwnEntry(registry: Record<string, unknown>, name: string, entry: unknown): void {
  Object.defineProperty(registry, name, { value: entry, enumerable: true, writable: true, configurable: true });
}

function encodeBytes(bytes: Buffer | null): string | null {
  return bytes === null ? null : bytes.toString('base64');
}

function decodeBytes(stored: string | null): Buffer | null {
  return stored === null ? null : Buffer.from(stored, 'base64');
}

function hashOrNull(bytes: Buffer | null): string | null {
  return bytes === null ? null : sha256Text(bytes);
}

/** The hash of one raw ~/.claude.json entry, as apply records it in userAfter.claudeServers. */
function rawEntryHash(entry: unknown): string {
  return sha256Text(JSON.stringify(entry));
}

/** The raw hash of every server in ~/.claude.json, or null when the file cannot be read. */
function claudeServerHashes(): Record<string, string> | null {
  try {
    const raw = readClaudeUserServersRawStrict();
    return Object.fromEntries(Object.entries(raw).map(([name, entry]) => [name, rawEntryHash(entry)]));
  } catch {
    return null;
  }
}

/** The user-scope targets as they are on disk now. */
function captureUserBefore(): UserBefore {
  return {
    registry: encodeBytes(readBytesOrNull(getUnifiedMcpRegistryPath())),
    registryState: encodeBytes(readBytesOrNull(getUnifiedMcpRegistryStatePath())),
    codex: encodeBytes(readBytesOrNull(getCodexConfigPath())),
    claudeServers: readClaudeUserServersRawStrict(),
  };
}

/** Writes the plan's items. The order is fixed: read the before state, persist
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
  // so they are neither recorded as such nor left in the registry by rollback. The merge read below still derives them, for the write.
  const registryExisted = findExistingUnifiedMcpRegistryPath() !== undefined;
  const registryMerged = userItems.length > 0 ? readUnifiedMcpRegistryStrict() : null;
  const registryBeforeOf = (name: string): UnifiedMcpRegistryEntry | null => (registryExisted ? ownEntry(registryMerged, name) : null);
  const userBefore = userItems.length > 0 ? captureUserBefore() : null;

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
  if (userBefore) writeProtectedFile(join(stateDir, USER_BEFORE_FILE), JSON.stringify(userBefore, null, 2));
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
  const userAfter: UserAfter = { registry: null, registryState: null, codex: null, claudeServers: null };
  const manifestOf = (): Manifest => ({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    id,
    createdAt: new Date().toISOString(),
    from: plan.from,
    scope: plan.scope,
    servers,
    files,
    ...(userBefore ? { userAfter } : {}),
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
      const next: UnifiedMcpRegistry = { ...(registryMerged ?? {}) };
      try {
        for (const item of userItems) {
          const name = item.name ?? '';
          setOwnEntry(next, name, item.entry);
          const before = registryBeforeOf(name);
          servers.push({ name, scope: 'user', sha256Before: before ? sha256Entry(before) : null, sha256After: sha256Entry(item.entry as UnifiedMcpRegistryEntry) });
        }
        writeUnifiedMcpRegistry(next);
        // Taken right after the write, before the sync: a sync that fails still leaves the registry hash recorded for rollback.
        userAfter.registry = hashOrNull(readBytesOrNull(getUnifiedMcpRegistryPath()));
        syncUnifiedMcpRegistryTargets({});
      } finally {
        // Taken also when the sync threw: rollback compares against what the targets hold now, whatever the sync left.
        userAfter.registryState = hashOrNull(readBytesOrNull(getUnifiedMcpRegistryStatePath()));
        userAfter.codex = hashOrNull(readBytesOrNull(getCodexConfigPath()));
        userAfter.claudeServers = claudeServerHashes();
      }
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

function readUserBefore(stateDir: string): UserBefore {
  return readJsonObjectStrict(join(stateDir, USER_BEFORE_FILE)) as unknown as UserBefore;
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

/** The registry a file holds as bytes: no file is no entries. Read as stored, with no normalization. */
function registryOf(bytes: Buffer | null): UnifiedMcpRegistry {
  if (bytes === null) return {};
  const parsed: unknown = JSON.parse(bytes.toString('utf-8'));
  if (!isRecord(parsed)) {
    throw new Error(`Expected a JSON object in ${getUnifiedMcpRegistryPath()}`);
  }
  return parsed as UnifiedMcpRegistry;
}

/** The registry after rollback, before it is written: each accepted record back to its registry entry before apply, or removed. */
function registryAfterRollback(current: UnifiedMcpRegistry, accepted: ServerRecord[], before: UnifiedMcpRegistry): UnifiedMcpRegistry {
  const next: UnifiedMcpRegistry = { ...current };
  for (const record of accepted) {
    const beforeEntry = ownEntry(before, record.name);
    if (beforeEntry !== null) {
      setOwnEntry(next, record.name, beforeEntry);
    } else {
      delete next[record.name];
    }
  }
  return next;
}

/**
 * The raw mcpServers after rollback, before it is written. Accepted records get their raw entry from before apply, or lose it
 * when there was none. Another server that apply's sync rewrote (its current raw hash is the one apply recorded) gets its raw
 * entry back too, since the sync loses fields such as cwd, oauth and headersHelper. Anything else stays as it is.
 */
function claudeServersAfterRollback(
  current: Record<string, unknown>,
  accepted: ServerRecord[],
  before: Record<string, unknown>,
  userAfter: UserAfter,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  const acceptedNames = new Set(accepted.map(record => record.name));
  for (const name of acceptedNames) {
    if (Object.hasOwn(before, name)) {
      setOwnEntry(next, name, before[name]);
    } else {
      delete next[name];
    }
  }
  for (const name of Object.keys(before)) {
    if (acceptedNames.has(name) || !Object.hasOwn(current, name)) continue;
    const afterHash = userAfter.claudeServers === null ? null : ownValue(userAfter.claudeServers, name);
    const rewritten = rawEntryHash(current[name]) === afterHash && canonicalJson(current[name]) !== canonicalJson(before[name]);
    if (rewritten) setOwnEntry(next, name, before[name]);
  }
  return next;
}

/** Writes the mcpServers of ~/.claude.json. Other keys of the file are kept. */
function writeClaudeServers(path: string, servers: Record<string, unknown>): void {
  const doc = existsSync(path) ? readJsonObjectStrict(path) : {};
  const next: Record<string, unknown> = { ...doc };
  if (Object.keys(servers).length > 0) {
    next.mcpServers = servers;
  } else {
    delete next.mcpServers;
  }
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteJsonSync(path, next);
}

/** Writes a file back to its exact bytes from before apply, or removes it when it did not exist. */
function restoreBytes(path: string, bytes: Buffer | null): void {
  if (bytes === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, bytes);
}

/** The managed-server state as a JSON object, or null when there is no state file. */
function parseManagedState(bytes: Buffer | null): Record<string, unknown> | null {
  if (bytes === null) return null;
  const parsed: unknown = JSON.parse(bytes.toString('utf-8'));
  return isRecord(parsed) ? parsed : null;
}

/** The names the state lists as synced into this Claude MCP config. */
function managedNamesFor(state: Record<string, unknown> | null, claudePath: string): string[] {
  const byClaude = state?.managedServersByClaudeConfig;
  if (!isRecord(byClaude)) return [];
  const names = ownValue(byClaude, resolve(claudePath));
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === 'string') : [];
}

/**
 * Undoes the user-scope records. The rollback reads every target and judges every record first; only then does it write, in
 * a fixed order: ~/.claude.json, config.toml, the managed-server state, the registry. A record is settled only after every write
 * has landed, and a record refused in one target is left alone in all of them, so a retry after the user fixes the refusal
 * goes through the same steps. The sync is never run here: it would rewrite the targets from the registry.
 */
function rollbackUserScope(
  records: ServerRecord[],
  userBefore: UserBefore,
  userAfter: UserAfter,
  result: RollbackResult,
  settled: Set<string>,
): void {
  const registryPath = getUnifiedMcpRegistryPath();
  const statePath = getUnifiedMcpRegistryStatePath();
  const codexPath = getCodexConfigPath();
  const claudePath = getClaudeMcpConfigPath();

  // Phase 1: read every target and judge every record. Nothing is written here, so a target that cannot be read throws
  // before the first write.
  const registryBeforeBytes = decodeBytes(userBefore.registry);
  const registryBefore = registryOf(registryBeforeBytes);
  const registryNowBytes = readBytesOrNull(registryPath);
  const registryNow = registryOf(registryNowBytes);
  const stateNowBytes = readBytesOrNull(statePath);
  const codexNowBytes = readBytesOrNull(codexPath);
  const claudeNow = readClaudeUserServersRawStrict();
  const claudeNowNormalized = extractClaudeMcpRegistry({ mcpServers: claudeNow });
  const claudeBeforeNormalized = extractClaudeMcpRegistry({ mcpServers: userBefore.claudeServers });

  const judged = records.map(record => {
    const name = record.name;

    // The registry entry is what apply wrote, or what it was before apply (also when the entry is absent).
    const registryNowEntry = ownEntry(registryNow, name);
    const registryBeforeEntry = ownEntry(registryBefore, name);
    const registryHash = registryNowEntry ? sha256Entry(registryNowEntry) : null;
    const registryOk = registryHash === record.sha256After
      || registryHash === (registryBeforeEntry ? sha256Entry(registryBeforeEntry) : null);

    // The raw ~/.claude.json entry: what apply left, what it was before apply, or what the sync rewrote.
    const claudeBefore = ownValue(userBefore.claudeServers, name);
    const claudeNowRaw = ownValue(claudeNow, name);
    const claudeNowHash = claudeNowRaw === null ? null : rawEntryHash(claudeNowRaw);
    const claudeAfter = userAfter.claudeServers === null ? null : ownValue(userAfter.claudeServers, name);
    const normalizedNow = ownEntry(claudeNowNormalized, name);
    const normalizedNowHash = normalizedNow ? sha256Entry(normalizedNow) : null;
    const normalizedBefore = ownEntry(claudeBeforeNormalized, name);
    const normalizedBeforeHash = normalizedBefore ? sha256Entry(normalizedBefore) : null;
    const claudeOk = canonicalJson(claudeNowRaw) === canonicalJson(claudeBefore)
      || (claudeNowHash !== null && claudeNowHash === claudeAfter)
      || normalizedNowHash === record.sha256After
      || normalizedNowHash === normalizedBeforeHash;

    return { record, registryOk, claudeOk };
  });

  for (const judgement of judged) {
    const name = judgement.record.name;
    if (!judgement.registryOk) result.refused.push({ target: 'mcp-registry', name, reason: 'changed-since-apply' });
    if (!judgement.claudeOk) result.refused.push({ target: claudePath, name, reason: 'changed-since-apply' });
  }
  // A record refused in one target is not touched in any of them.
  let accepted = judged.filter(judgement => judgement.registryOk && judgement.claudeOk).map(judgement => judgement.record);
  let clean = accepted.length === records.length;

  // Phase 2, step 1: ~/.claude.json, one write. The write is read back; a record whose entry did not land is refused here,
  // before any other target is written.
  const claudeNext = claudeServersAfterRollback(claudeNow, accepted, userBefore.claudeServers, userAfter);
  if (canonicalJson(claudeNext) !== canonicalJson(claudeNow)) {
    writeClaudeServers(claudePath, claudeNext);
    const landed = readClaudeUserServersRawStrict();
    const notLanded = accepted.filter(record => canonicalJson(ownValue(landed, record.name)) !== canonicalJson(ownValue(claudeNext, record.name)));
    for (const record of notLanded) {
      result.refused.push({ target: claudePath, name: record.name, reason: 'restore-not-verified' });
    }
    accepted = accepted.filter(record => !notLanded.includes(record));
    clean = clean && notLanded.length === 0;
  }

  // Everything below depends on whether the rollback is clean. Only a clean rollback puts a target back to its bytes from before
  // apply; otherwise the accepted records are undone one by one and the rest of the file is kept as the user has it.
  const registryRestorable = clean && hashOrNull(registryNowBytes) === userAfter.registry;
  const registryNext = registryRestorable ? registryBefore : registryAfterRollback(registryNow, accepted, registryBefore);

  // Phase 2, step 2: config.toml. Unchanged since apply: its bytes from before apply. Otherwise only the managed block is synced
  // to the registry as it is after rollback.
  const codexRestorable = clean && hashOrNull(codexNowBytes) === userAfter.codex;
  if (codexRestorable) {
    restoreBytes(codexPath, decodeBytes(userBefore.codex));
  } else {
    const content = codexNowBytes === null ? '' : codexNowBytes.toString('utf-8');
    const next = syncCodexConfigToml(content, registryNext);
    if (next.changed) {
      mkdirSync(dirname(codexPath), { recursive: true });
      atomicWriteFileSync(codexPath, next.content);
    }
  }

  // Phase 2, step 3: the managed-server state. Unchanged since apply: its bytes from before apply. Otherwise only the accepted
  // names that were not managed before apply leave the list of this Claude config.
  const stateRestorable = clean && hashOrNull(stateNowBytes) === userAfter.registryState;
  if (stateRestorable) {
    restoreBytes(statePath, decodeBytes(userBefore.registryState));
  } else {
    const beforeNames = managedNamesFor(parseManagedState(decodeBytes(userBefore.registryState)), claudePath);
    const leaving = accepted.map(record => record.name).filter(name => !beforeNames.includes(name));
    const state = parseManagedState(stateNowBytes);
    const key = resolve(claudePath);
    const byClaude = state?.managedServersByClaudeConfig;
    if (state && leaving.length > 0 && isRecord(byClaude) && Array.isArray(ownValue(byClaude, key))) {
      const names = ownValue(byClaude, key) as unknown[];
      const kept = names.filter(name => !(typeof name === 'string' && leaving.includes(name)));
      if (kept.length !== names.length) {
        byClaude[key] = kept;
        atomicWriteJsonSync(statePath, state);
      }
    }
  }

  // Phase 2, step 4: the registry, last. Unchanged since apply and clean: its bytes from before apply, or removed when there was no
  // file. Otherwise the accepted records go back one by one.
  if (registryRestorable) {
    restoreBytes(registryPath, registryBeforeBytes);
  } else if (canonicalJson(registryNext) !== canonicalJson(registryNow)) {
    writeUnifiedMcpRegistry(registryNext);
  }

  // Phase 3: every write has landed. Settle the accepted records and report them.
  for (const record of accepted) {
    settled.add(serverKey(record));
    const hadRegistryEntry = ownEntry(registryBefore, record.name) !== null;
    const hadClaudeEntry = ownValue(userBefore.claudeServers, record.name) !== null;
    if (hadRegistryEntry || hadClaudeEntry) {
      result.reverted.push(record.name);
    } else {
      result.removed.push(record.name);
    }
  }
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
  const userRecords = manifest.servers.filter(server => server.scope === 'user');
  const userBefore = userRecords.length > 0 ? readUserBefore(stateDir) : null;
  const userAfter = manifest.userAfter;
  if (userRecords.length > 0 && (userBefore === null || userAfter === undefined)) {
    throw new Error(`Unsupported migration manifest: ${manifestPath}`);
  }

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

    if (userBefore !== null && userAfter !== undefined) {
      rollbackUserScope(userRecords, userBefore, userAfter, result, settledServers);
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
