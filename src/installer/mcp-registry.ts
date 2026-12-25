import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, normalize, resolve } from 'path';
import { createHash } from 'crypto';
import { isDeepStrictEqual } from 'util';

import { atomicWriteJsonSync } from '../lib/atomic-write.js';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import {
  getGlobalOmcConfigPath,
  getGlobalOmcConfigCandidates,
  getGlobalOmcStatePath,
  getGlobalOmcStateCandidates,
} from '../utils/paths.js';

export interface UnifiedMcpRegistryEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  headers?: Record<string, string>;
  url?: string;
  type?: string;
  timeout?: number;
  /** A dormant server is kept in the registry but not written to the host configs (Claude, Codex). */
  dormant?: boolean;
}

export type UnifiedMcpRegistry = Record<string, UnifiedMcpRegistryEntry>;

export interface UnifiedMcpRegistrySyncResult {
  registryPath: string;
  claudeConfigPath: string;
  codexConfigPath: string;
  registryExists: boolean;
  bootstrappedFromClaude: boolean;
  serverNames: string[];
  claudeChanged: boolean;
  codexChanged: boolean;
  unreadablePaths: string[];
  /** Registry names that Codex keeps from its own manual `[mcp_servers.<name>]` table, so they are not synced there. */
  codexSkippedNames: string[];
  /** One sentence, present only when a server changed on both sides and the registry version was kept. */
  claudeConflictNotice?: string;
}

export interface UnifiedMcpRegistryStatus {
  registryPath: string;
  claudeConfigPath: string;
  codexConfigPath: string;
  registryExists: boolean;
  serverNames: string[];
  claudeMissing: string[];
  claudeMismatched: string[];
  codexMissing: string[];
  codexMismatched: string[];
}

const MANAGED_START = '# BEGIN OMC MANAGED MCP REGISTRY';
const MANAGED_END = '# END OMC MANAGED MCP REGISTRY';
const DEFAULT_LAUNCHER_MCP_STARTUP_TIMEOUT_SEC = 15;
const CODEX_MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export function getUnifiedMcpRegistryPath(): string {
  return process.env.OMC_MCP_REGISTRY_PATH?.trim() || getGlobalOmcConfigPath('mcp-registry.json');
}

export function getUnifiedMcpRegistryStatePath(): string {
  return getGlobalOmcStatePath('mcp-registry-state.json');
}

function getUnifiedMcpRegistryPathCandidates(): string[] {
  if (process.env.OMC_MCP_REGISTRY_PATH?.trim()) {
    return [process.env.OMC_MCP_REGISTRY_PATH.trim()];
  }

  return getGlobalOmcConfigCandidates('mcp-registry.json');
}

function getUnifiedMcpRegistryStatePathCandidates(): string[] {
  return getGlobalOmcStateCandidates('mcp-registry-state.json');
}

/**
 * Whether a resolved config dir is the default ~/.claude. Claude Code treats any
 * explicit CLAUDE_CONFIG_DIR as a custom profile, even one naming ~/.claude, so
 * `omc launch` unsets CLAUDE_CONFIG_DIR for this dir.
 */
export function isDefaultClaudeConfigDirPath(configDir: string): boolean {
  // A trailing separator names the same directory (getClaudeConfigDir strips it too).
  return normalize(configDir).replace(/[\\/]+$/, '') === join(homedir(), '.claude');
}

/**
 * The .claude.json that holds Claude Code's user-scoped MCP servers for a config
 * dir. Claude Code reads join(CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), so
 * a profile keeps its own file. The default ~/.claude keeps ~/.claude.json even
 * when CLAUDE_CONFIG_DIR names it, because `omc launch` unsets the variable for
 * that dir and its sessions read ~/.claude.json.
 */
export function getClaudeJsonPathForConfigDir(configDir: string): string {
  return isDefaultClaudeConfigDirPath(configDir)
    ? join(homedir(), '.claude.json')
    : join(configDir, '.claude.json');
}

/**
 * The Claude MCP config for a config dir: CLAUDE_MCP_CONFIG_PATH when it is set,
 * otherwise the .claude.json Claude Code reads for that dir. `omc setup` syncs
 * the registry into it, `omc doctor conflicts` checks it, and `omc launch` seeds
 * its runtime mcpServers from it.
 */
export function getClaudeMcpConfigPath(configDir = getClaudeConfigDir()): string {
  if (process.env.CLAUDE_MCP_CONFIG_PATH?.trim()) {
    return process.env.CLAUDE_MCP_CONFIG_PATH.trim();
  }

  return getClaudeJsonPathForConfigDir(configDir);
}

export function getCodexConfigPath(): string {
  const codexHome = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  return join(codexHome, 'config.toml');
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return !!value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.values(value).every(item => typeof item === 'string');
}

const RETIRED_TEAM_MCP_PATH_PATTERN = /(^|[\\/])bridge[\\/]+team-mcp\.cjs$/i;

function isRetiredTeamMcpEntry(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const raw = value as Record<string, unknown>;
  const args = Array.isArray(raw.args) && raw.args.every(item => typeof item === 'string')
    ? raw.args
    : [];

  return args.some(arg => RETIRED_TEAM_MCP_PATH_PATTERN.test(arg));
}

function launcherCommandBasename(command: string): string {
  return command.replace(/\\/g, '/').trim().split('/').pop()?.toLowerCase() ?? '';
}

function isLauncherBackedMcpCommand(command: string, args: readonly string[]): boolean {
  const base = launcherCommandBasename(command);
  if (base === 'npx' || base === 'uvx') {
    return true;
  }

  return base === 'npm' && args[0]?.toLowerCase() === 'exec';
}

function normalizeRegistryEntry(value: unknown): UnifiedMcpRegistryEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }

  if (isRetiredTeamMcpEntry(value)) {
    return null;
  }

  const raw = value as Record<string, unknown>;
  const command = typeof raw.command === 'string' && raw.command.trim().length > 0
    ? raw.command.trim()
    : undefined;
  const url = typeof raw.url === 'string' && raw.url.trim().length > 0
    ? raw.url.trim()
    : undefined;
  const type = typeof raw.type === 'string' && raw.type.trim().length > 0
    ? raw.type.trim()
    : undefined;

  if (!command && !url) {
    return null;
  }

  const args = Array.isArray(raw.args) && raw.args.every(item => typeof item === 'string')
    ? [...raw.args]
    : [];
  const env = isStringRecord(raw.env) ? { ...raw.env } : undefined;
  const headers = isStringRecord(raw.headers) ? { ...raw.headers } : undefined;
  const timeout = typeof raw.timeout === 'number' && Number.isFinite(raw.timeout) && raw.timeout > 0
    ? raw.timeout
    : undefined;
  const effectiveTimeout =
    timeout ?? (command && isLauncherBackedMcpCommand(command, args) ? DEFAULT_LAUNCHER_MCP_STARTUP_TIMEOUT_SEC : undefined);

  return {
    ...(command ? { command } : {}),
    ...(args.length > 0 ? { args } : {}),
    ...(env && Object.keys(env).length > 0 ? { env } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(url ? { url } : {}),
    ...(type ? { type } : {}),
    ...(effectiveTimeout ? { timeout: effectiveTimeout } : {}),
    ...(raw.dormant === true ? { dormant: true } : {}),
  };
}

function normalizeRegistry(value: unknown): UnifiedMcpRegistry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const entries: UnifiedMcpRegistry = {};
  for (const [name, entry] of Object.entries(value)) {
    const trimmedName = name.trim();
    if (!trimmedName) continue;
    const normalized = normalizeRegistryEntry(entry);
    if (normalized) {
      entries[trimmedName] = normalized;
    }
  }

  return Object.fromEntries(
    Object.entries(entries).sort(([left], [right]) => left.localeCompare(right))
  );
}

export function extractClaudeMcpRegistry(settings: Record<string, unknown>): UnifiedMcpRegistry {
  return normalizeRegistry(settings.mcpServers);
}

export function stripRetiredTeamMcpServers<T extends Record<string, unknown>>(settings: T): { settings: T; changed: boolean } {
  const mcpServers = settings.mcpServers;
  if (!mcpServers || typeof mcpServers !== 'object' || Array.isArray(mcpServers)) {
    return { settings, changed: false };
  }

  let changed = false;
  const nextServers: Record<string, unknown> = {};

  for (const [name, entry] of Object.entries(mcpServers)) {
    if (isRetiredTeamMcpEntry(entry)) {
      changed = true;
      continue;
    }
    nextServers[name] = entry;
  }

  if (!changed) {
    return { settings, changed: false };
  }

  const nextSettings = { ...settings } as Record<string, unknown>;
  if (Object.keys(nextServers).length === 0) {
    delete nextSettings.mcpServers;
  } else {
    nextSettings.mcpServers = nextServers;
  }

  return { settings: nextSettings as T, changed: true };
}

function loadRegistryFromDisk(path: string): UnifiedMcpRegistry {
  try {
    return normalizeRegistry(JSON.parse(readFileSync(path, 'utf-8')));
  } catch {
    return {};
  }
}

/** Reads the registry file as written, failing when it is not a JSON object, so a write never replaces it with less. */
function readRawRegistryFileStrict(path: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    // The parser message quotes part of the file, which can hold a secret, so only the path is reported.
    throw new Error(`MCP registry ${path} is not valid JSON; fix or remove it. Nothing was written.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`MCP registry ${path} must hold a JSON object; fix or remove it. Nothing was written.`);
  }
  return parsed as Record<string, unknown>;
}

function ensureParentDir(path: string): void {
  const parent = dirname(path);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
  }
}

/**
 * Writes a file that holds MCP entries, which can carry credentials in their args. A new file is created 0600.
 * With `tightenExisting` (the OMC registry, which OMC owns), an existing file is set to 0600 before the content goes in.
 * Other files, such as the user's Claude and Codex configs, keep the mode they have: their owner decided it. A chmod
 * that the file system refuses is not fatal; the write goes through with the mode the file already has.
 */
function writeMcpFileSync(path: string, content: string, tightenExisting: boolean): void {
  if (tightenExisting && existsSync(path)) {
    try {
      chmodSync(path, 0o600);
    } catch {
      // Keep going: the file is still written, with the mode it has.
    }
  }
  writeFileSync(path, content, { mode: 0o600 });
}

/** SHA-256 digests of a server as the last sync left it: the registry entry, and the Claude entry the sync wrote. No secret value is stored. */
interface SyncedServerDigests {
  registry: string | null;
  claude: string | null;
}

interface ManagedServerState {
  /** The names from the last sync, which is all a state from an older OMC records. */
  serverNames: string[];
  /**
   * The names synced into each Claude MCP config, by resolved path. The names of
   * a state from an older OMC count as synced into the file that OMC synced into
   * (see readManagedServerState).
   */
  serverNamesByClaudeConfig: Map<string, string[]>;
  /** Per resolved Claude config path: the digests the last sync left for each server it wrote there. Absent for a state from an older OMC. */
  syncedByClaudeConfig: Map<string, Record<string, SyncedServerDigests>>;
}

function parseServerNames(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').sort((a, b) => a.localeCompare(b))
    : [];
}

/** The file an older OMC synced into: CLAUDE_MCP_CONFIG_PATH, or else the .claude.json next to the config dir. */
function getOlderSyncClaudeConfigPath(): string {
  return process.env.CLAUDE_MCP_CONFIG_PATH?.trim() || join(dirname(getClaudeConfigDir()), '.claude.json');
}

/**
 * Reads the managed-server state for a sync of claudeConfigPath, the Claude MCP
 * config whose current servers are claudeConfigServerNames.
 */
function readManagedServerState(claudeConfigPath: string, claudeConfigServerNames: string[]): ManagedServerState {
  for (const statePath of getUnifiedMcpRegistryStatePathCandidates()) {
    if (!existsSync(statePath)) {
      continue;
    }

    try {
      const state = JSON.parse(readFileSync(statePath, 'utf-8')) as {
        managedServers?: unknown;
        managedServersByClaudeConfig?: unknown;
        syncedByClaudeConfig?: unknown;
      };
      const serverNames = parseServerNames(state.managedServers);
      const byClaudeConfig = state.managedServersByClaudeConfig;
      if (!byClaudeConfig || typeof byClaudeConfig !== 'object' || Array.isArray(byClaudeConfig)) {
        // A state from an older OMC lists the names without the file. Record them for
        // the file that OMC synced into, so that a later sync of that file still
        // removes the ones that left the registry. When that is not the file this
        // sync writes, leave out the names this file already has: an OMC that
        // already synced a profile into its own .claude.json wrote the same format,
        // so such a name may have been synced here, and in the older file it could
        // name a server the user added there.
        const olderSyncClaudeConfigPath = resolve(getOlderSyncClaudeConfigPath());
        const olderSyncServerNames = olderSyncClaudeConfigPath === resolve(claudeConfigPath)
          ? serverNames
          : serverNames.filter(name => !claudeConfigServerNames.includes(name));
        const serverNamesByClaudeConfig = new Map<string, string[]>();
        if (olderSyncServerNames.length > 0) {
          serverNamesByClaudeConfig.set(olderSyncClaudeConfigPath, olderSyncServerNames);
        }
        return { serverNames, serverNamesByClaudeConfig, syncedByClaudeConfig: new Map() };
      }

      return {
        serverNames,
        serverNamesByClaudeConfig: new Map(
          Object.entries(byClaudeConfig).map(([configPath, names]) => [configPath, parseServerNames(names)]),
        ),
        syncedByClaudeConfig: parseSyncedByClaudeConfig(state.syncedByClaudeConfig),
      };
    } catch {
      return { serverNames: [], serverNamesByClaudeConfig: new Map(), syncedByClaudeConfig: new Map() };
    }
  }

  return { serverNames: [], serverNamesByClaudeConfig: new Map(), syncedByClaudeConfig: new Map() };
}

function writeManagedServerState(
  state: ManagedServerState,
  claudeConfigPath: string,
  serverNames: string[],
  digests: Record<string, SyncedServerDigests>,
): void {
  const sortedNames = [...serverNames].sort((a, b) => a.localeCompare(b));
  const byClaudeConfig = new Map(state.serverNamesByClaudeConfig);
  byClaudeConfig.set(resolve(claudeConfigPath), sortedNames);
  const syncedByClaudeConfig = new Map(state.syncedByClaudeConfig);
  syncedByClaudeConfig.set(resolve(claudeConfigPath), digests);
  const statePath = getUnifiedMcpRegistryStatePath();
  ensureParentDir(statePath);
  writeFileSync(statePath, JSON.stringify({
    managedServers: sortedNames,
    managedServersByClaudeConfig: Object.fromEntries([...byClaudeConfig].filter(([, names]) => names.length > 0)),
    syncedByClaudeConfig: Object.fromEntries([...syncedByClaudeConfig].filter(([, servers]) => Object.keys(servers).length > 0)),
  }, null, 2));
}

/** The digests the state records per Claude config path. A malformed entry is dropped, so that server counts as never synced. */
function parseSyncedByClaudeConfig(value: unknown): Map<string, Record<string, SyncedServerDigests>> {
  const byConfig = new Map<string, Record<string, SyncedServerDigests>>();
  if (!isRecord(value)) return byConfig;
  const isDigest = (item: unknown): item is string | null => item === null || typeof item === 'string';
  for (const [configPath, servers] of Object.entries(value)) {
    if (!isRecord(servers)) continue;
    const digests: Record<string, SyncedServerDigests> = {};
    for (const [name, pair] of Object.entries(servers)) {
      if (isRecord(pair) && isDigest(pair.registry) && isDigest(pair.claude)) {
        digests[name] = { registry: pair.registry, claude: pair.claude };
      }
    }
    byConfig.set(configPath, digests);
  }
  return byConfig;
}

/** A SHA-256 of the value's JSON with keys sorted, or null for no value. Only the digest is stored, so a secret in env stays out of the state. */
function digestEntry(value: unknown): string | null {
  if (value === undefined) return null;
  const canonical = JSON.stringify(value, (_key, item: unknown) => (
    isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : item
  ));
  return createHash('sha256').update(canonical).digest('hex');
}

/** The Claude MCP servers a sync starts from: the config's own over the legacy settings copies of the same name, without retired team entries. */
function currentClaudeServersOf(existingClaudeConfig: Record<string, unknown>, legacySettingsServers: Record<string, unknown>): Record<string, unknown> {
  const rawExistingServers = existingClaudeConfig.mcpServers;
  const existingServers: Record<string, unknown> = isRecord(rawExistingServers) ? rawExistingServers : {};
  // An entry already in ~/.claude.json overrides a legacy settings copy of the same name.
  return {
    ...withoutRetiredTeamMcpEntries(legacySettingsServers),
    ...withoutRetiredTeamMcpEntries(existingServers),
  };
}

interface ClaudeChanges {
  /** Names whose registry entry takes a change made in the Claude config. */
  pulled: string[];
  /** Names the registry version is kept for: changed on both sides, or the Claude entry is not a valid registry entry. */
  conflicts: string[];
}

/**
 * Takes a change made in the Claude config since the last sync (a server edited or removed with `claude mcp`) into the registry,
 * when the registry entry did not change since then. A server changed on both sides keeps the registry entry.
 * A name without a recorded last sync is not in `synced`, so it keeps the registry version. A name in `explicitNames` was written
 * by the caller itself, so its registry entry stays.
 */
function pullClaudeChangesIntoRegistry(
  registry: UnifiedMcpRegistry,
  claudeServers: Record<string, unknown>,
  synced: Record<string, SyncedServerDigests>,
  explicitNames: ReadonlySet<string>,
): ClaudeChanges {
  const changes: ClaudeChanges = { pulled: [], conflicts: [] };
  for (const [name, last] of Object.entries(synced)) {
    if (explicitNames.has(name)) continue;
    const claudeEntry = claudeServers[name];
    if (digestEntry(claudeEntry) === last.claude) continue;
    if (digestEntry(registry[name]) !== last.registry) {
      changes.conflicts.push(name);
      continue;
    }
    if (claudeEntry === undefined) {
      delete registry[name];
      changes.pulled.push(name);
      continue;
    }
    const entry = normalizeRegistryEntry(claudeEntry);
    if (entry) {
      registry[name] = entry;
      changes.pulled.push(name);
    } else {
      changes.conflicts.push(name);
    }
  }
  return changes;
}

/** Writes the pulled registry entries into the registry file; every other entry is left as it is on disk. */
function writePulledRegistryEntries(registry: UnifiedMcpRegistry, names: string[]): void {
  const raw = readUnifiedMcpRegistryRawStrict();
  for (const name of names) {
    if (registry[name] === undefined) {
      delete raw[name];
    } else {
      raw[name] = registry[name];
    }
  }
  writeUnifiedMcpRegistry(raw);
}

function describeClaudeConflicts(names: string[]): string {
  return `Kept the registry version of ${names.join(', ')}: each changed on both sides, or its Claude entry is not a valid registry entry.`;
}

/**
 * The names an earlier sync wrote into claudeConfigPath, which this sync removes
 * once they leave the registry. Names synced into another file do not count, so
 * a server with the same name that OMC did not write into this file stays.
 */
function getManagedServerNamesForClaudeConfig(state: ManagedServerState, claudeConfigPath: string): string[] {
  return state.serverNamesByClaudeConfig.get(resolve(claudeConfigPath)) ?? [];
}

function bootstrapRegistryFromClaude(settings: Record<string, unknown>, registryPath: string): UnifiedMcpRegistry {
  const registry = extractClaudeMcpRegistry(settings);
  if (Object.keys(registry).length === 0) {
    return {};
  }

  ensureParentDir(registryPath);
  writeMcpFileSync(registryPath, JSON.stringify(registry, null, 2), true);
  return registry;
}

/**
 * Whether the extension manager is on (OMC_EXT_MANAGER=1). Defined here, not in mcp/ext-manager.ts: that module loads the
 * MCP SDK, and this one is loaded by the plugin HUD, which must run without node_modules.
 */
export function isExtManagerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMC_EXT_MANAGER === '1';
}

/**
 * The servers the host configs (Claude, Codex) receive. Dormant servers are left out, so the `dormant` flag is never
 * written to them.
 */
function hostRegistry(registry: UnifiedMcpRegistry): UnifiedMcpRegistry {
  // Without OMC_EXT_MANAGER=1 nothing can enable a dormant server, so every entry goes to the host configs, as before.
  if (!isExtManagerEnabled(process.env)) return registry;
  return Object.fromEntries(Object.entries(registry).filter(([, entry]) => entry.dormant !== true));
}

/** The unified registry as it is on disk, without bootstrapping from the Claude config. Empty when there is no file. */
export function loadUnifiedMcpRegistry(): UnifiedMcpRegistry {
  for (const registryPath of getUnifiedMcpRegistryPathCandidates()) {
    if (existsSync(registryPath)) return loadRegistryFromDisk(registryPath);
  }
  return {};
}

function loadOrBootstrapRegistry(settings: Record<string, unknown>): {
  registry: UnifiedMcpRegistry;
  registryExists: boolean;
  bootstrappedFromClaude: boolean;
} {
  for (const registryPath of getUnifiedMcpRegistryPathCandidates()) {
    if (existsSync(registryPath)) {
      return {
        registry: loadRegistryFromDisk(registryPath),
        registryExists: true,
        bootstrappedFromClaude: false,
      };
    }
  }

  const registryPath = getUnifiedMcpRegistryPath();
  const registry = bootstrapRegistryFromClaude(settings, registryPath);
  return {
    registry,
    registryExists: Object.keys(registry).length > 0,
    bootstrappedFromClaude: Object.keys(registry).length > 0,
  };
}

function entriesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Claude Code writes "type": "stdio" next to a command; a registry entry leaves it out, so it is not a difference. */
function withoutStdioType(entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistryEntry {
  if (entry.type !== 'stdio' || !entry.command) return entry;
  const copy = { ...entry };
  delete copy.type;
  return copy;
}

function codexEntriesEqual(
  codexEntry: UnifiedMcpRegistryEntry,
  registryEntry: UnifiedMcpRegistryEntry,
  typeFieldPresent: boolean,
  unsupported: boolean,
): boolean {
  if (unsupported) return false;
  if (typeFieldPresent && codexEntry.type === undefined) {
    return false;
  }

  const comparableCodexEntry = { ...codexEntry };
  const comparableRegistryEntry = { ...registryEntry };
  if (typeFieldPresent) {
    comparableCodexEntry.type = normalizeCodexMcpType(codexEntry.type);
    comparableRegistryEntry.type = normalizeCodexMcpType(
      registryEntry.type ?? inferCodexMcpTransportType(registryEntry),
    );
  } else {
    const inferredType = inferCodexMcpTransportType(codexEntry);
    if (
      registryEntry.type !== undefined
      && normalizeCodexMcpType(registryEntry.type) !== inferredType
    ) {
      return false;
    }
    delete comparableRegistryEntry.type;
  }
  return isDeepStrictEqual(comparableCodexEntry, comparableRegistryEntry);
}

function normalizeCodexMcpType(type: string | undefined): string | undefined {
  // Codex doesn't distinguish between specific HTTP-like types; it infers the
  // transport method from 'url' vs 'command'. Map all HTTP variants to 'http'.
  return (type === 'streamable-http' || type === 'sse') ? 'http' : type;
}

function inferCodexMcpTransportType(entry: UnifiedMcpRegistryEntry): string | undefined {
  if (entry.command && !entry.url) return 'stdio';
  if (entry.url && !entry.command) return 'http';
  return undefined;
}

export function applyRegistryToClaudeSettings(
  settings: Record<string, unknown>,
): { settings: Record<string, unknown>; changed: boolean } {
  const nextSettings = { ...settings };
  const changed = Object.prototype.hasOwnProperty.call(nextSettings, 'mcpServers');
  delete nextSettings.mcpServers;

  return {
    settings: nextSettings,
    changed,
  };
}

/** The fields the registry defines for a server. Any other field of a Claude MCP entry belongs to the user and survives a sync. */
const REGISTRY_ENTRY_FIELDS: ReadonlySet<string> = new Set(['command', 'args', 'env', 'headers', 'url', 'type', 'timeout']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Drops retired team MCP runtime entries under any name, as normalization always did. */
function withoutRetiredTeamMcpEntries(servers: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(servers).filter(([, entry]) => !isRetiredTeamMcpEntry(entry)));
}

/**
 * The Claude MCP entry for a registry server. An existing entry with the same command and url keeps
 * the fields the registry does not define (cwd, oauth, headersHelper, ...), and the registry entry sets
 * the fields it defines. Any other existing entry is replaced by the registry entry.
 */
function mergeRegistryEntryIntoClaudeEntry(existing: unknown, registryEntry: UnifiedMcpRegistryEntry): Record<string, unknown> {
  const normalized = normalizeRegistryEntry(existing);
  if (!isRecord(existing) || !normalized || normalized.command !== registryEntry.command || normalized.url !== registryEntry.url) {
    return { ...registryEntry };
  }

  const unknownFields = Object.fromEntries(
    Object.entries(existing).filter(([key]) => !REGISTRY_ENTRY_FIELDS.has(key)),
  );
  return { ...unknownFields, ...registryEntry };
}

function syncClaudeMcpConfig(
  existingClaudeConfig: Record<string, unknown>,
  registry: UnifiedMcpRegistry,
  managedServerNames: string[] = [],
  legacySettingsServers: Record<string, unknown> = {},
): { claudeConfig: Record<string, unknown>; changed: boolean } {
  const currentServers = currentClaudeServersOf(existingClaudeConfig, legacySettingsServers);
  const registryNames = new Set(Object.keys(registry));
  const nextServers: Record<string, unknown> = {};

  for (const [name, entry] of Object.entries(currentServers)) {
    // Only a previously managed name that has left the registry is removed. A registry server is rewritten below.
    if (managedServerNames.includes(name) && !registryNames.has(name)) {
      continue;
    }
    nextServers[name] = entry;
  }

  for (const [name, entry] of Object.entries(registry)) {
    nextServers[name] = mergeRegistryEntryIntoClaudeEntry(currentServers[name], entry);
  }

  const nextClaudeConfig = { ...existingClaudeConfig };
  if (Object.keys(nextServers).length === 0) {
    delete nextClaudeConfig.mcpServers;
  } else {
    nextClaudeConfig.mcpServers = nextServers;
  }

  return {
    claudeConfig: nextClaudeConfig,
    changed: !entriesEqual(existingClaudeConfig, nextClaudeConfig),
  };
}

function escapeTomlString(value: string): string {
  // TOML basic strings (double-quoted) forbid all control chars U+0000-U+001F except tab (U+0009),
  // and also forbid U+007F (DEL).
  // Escape order: backslash first to avoid re-escaping.
  let result = value.replace(/\\/g, '\\\\');
  
  // Escape other special characters and control codes
  // An unpaired surrogate is not a Unicode scalar value, so TOML cannot carry it
  // either way: it has no UTF-8 encoding, and a \uXXXX escape naming a surrogate
  // is rejected outright by a conforming parser (Python's tomllib refuses the
  // whole document with "Escaped character is not a Unicode scalar value"), which
  // would make one bad value unreadable for the entire Codex config rather than
  // just for itself.
  //
  // Substitute U+FFFD, which is what the UTF-8 write produced anyway -- now
  // explicitly and with a document that still parses. A matched pair is a real
  // astral character and is left alone.
  result = result.replace(
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g,
    '\uFFFD',
  );

  result = result.replace(/["\n\r\t\b\f\0-\x07\x0b\x0e-\x1f\x7f]/g, (char) => {
    switch (char) {
      case '"':
        return '\\"';
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      case '\b':
        return '\\b';
      case '\f':
        return '\\f';
      default: {
        // All other control chars: escape as \uXXXX
        const code = char.charCodeAt(0);
        return `\\u${code.toString(16).padStart(4, '0')}`;
      }
    }
  });
  
  return result;
}

function unescapeTomlString(value: string): string {
  // Handle escape sequences in a single pass to avoid round-trip bugs:
  // - \uXXXX and \UXXXXXXXX (Unicode escapes)
  // - \" (quote), \\ (backslash), \n (newline), \r (carriage return), \t (tab), \b (backspace), \f (form feed)
  // Single pass prevents issues like C:\\users\\u0041dir being incorrectly decoded.
  return value.replace(/\\(U[0-9a-fA-F]{8}|u[0-9a-fA-F]{4}|["\\nrtbf])/g, (_, escaped: string) => {
    if (escaped[0] === 'U') {
      const codePoint = parseInt(escaped.slice(1), 16);
      return codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ? String.fromCodePoint(codePoint)
        : `\\${escaped}`;
    }
    if (escaped[0] === 'u') {
      // \uXXXX: decode unicode escape
      return String.fromCharCode(parseInt(escaped.slice(1), 16));
    }
    // Single-character escapes
    switch (escaped) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '"':
        return '"';
      case '\\':
        return '\\';
      default:
        return escaped;
    }
  });
}

function renderTomlString(value: string): string {
  return `"${escapeTomlString(value)}"`;
}

function isValidTomlLiteralContent(content: string, allowNewlines = false): boolean {
  // TOML literal strings permit only tab (U+0009) among control characters.
  // Multiline strings additionally permit line feed (U+000A).
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (
      code <= 0x08
      || (code >= 0x0A && code <= 0x1F && !(allowNewlines && code === 0x0A))
      || code === 0x7F
    ) {
      return false;
    }
  }
  return true;
}

function foldTomlMultilineBasicString(value: string): string {
  let result = '';
  for (let index = 0; index < value.length;) {
    if (value[index] !== '\\') {
      result += value[index++];
      continue;
    }

    let backslashEnd = index;
    while (value[backslashEnd] === '\\') backslashEnd++;
    let whitespaceEnd = backslashEnd;
    while (value[whitespaceEnd] === ' ' || value[whitespaceEnd] === '\t') whitespaceEnd++;

    const backslashCount = backslashEnd - index;
    if (backslashCount % 2 === 1 && value[whitespaceEnd] === '\n') {
      result += '\\'.repeat(backslashCount - 1);
      index = whitespaceEnd + 1;
      while (value[index] === ' ' || value[index] === '\t' || value[index] === '\n') index++;
      continue;
    }

    result += '\\'.repeat(backslashCount) + value.slice(backslashEnd, whitespaceEnd);
    index = whitespaceEnd;
  }
  return result;
}

function parseTomlQuotedString(value: string): string | undefined {
  const trimmed = value.trim();

  const multilineBasicMatch = trimmed.match(/^"""([\s\S]*?)"""\s*(?:#.*)?$/);
  if (multilineBasicMatch) {
    return unescapeTomlString(foldTomlMultilineBasicString(multilineBasicMatch[1].replace(/^\r?\n/, '')));
  }

  const multilineLiteralMatch = trimmed.match(/^'''([\s\S]*?)'''\s*(?:#.*)?$/);
  if (multilineLiteralMatch) {
    const content = multilineLiteralMatch[1].replace(/^\r?\n/, '');
    return isValidTomlLiteralContent(content, true) ? content : undefined;
  }

  const basicMatch = trimmed.match(/^"((?:\\.|[^"\\])*)"\s*(?:#.*)?$/);
  if (basicMatch) {
    return unescapeTomlString(basicMatch[1]);
  }

  // TOML literal string ('...'): single-line, no escape processing.
  // Reject raw CR/LF and multi-line; preserve every interior character verbatim.
  if (trimmed.startsWith("'") && !trimmed.includes('\n') && !trimmed.includes('\r')) {
    const literalMatch = trimmed.match(/^'([^']*)'\s*(?:#.*)?$/);
    if (literalMatch && isValidTomlLiteralContent(literalMatch[1])) {
      return literalMatch[1];
    }
  }

  return undefined;
}

function renderTomlStringArray(values: string[]): string {
  return `[${values.map(renderTomlString).join(', ')}]`;
}

function parseTomlStringArrayFallback(value: string): string[] | undefined {
  let i = 0;

  // Skip leading whitespace; require opening '['.
  while (i < value.length && (value[i] === ' ' || value[i] === '\t')) {
    i++;
  }
  if (i >= value.length || value[i] !== '[') {
    return undefined;
  }
  i++;

  const result: string[] = [];
  // TOML allows one trailing comma before ']'.
  let afterComma = false;

  for (;;) {
    // Skip horizontal whitespace between tokens.
    while (i < value.length && (value[i] === ' ' || value[i] === '\t')) {
      i++;
    }

    if (i >= value.length) {
      return undefined; // Unterminated: EOF before ']'.
    }

    // Empty array, or the closing bracket after a trailing comma.
    if (value[i] === ']' && (result.length === 0 || afterComma)) {
      i++;
      // After ']', allow only horizontal whitespace through EOF.
      while (i < value.length) {
        if (value[i] !== ' ' && value[i] !== '\t') {
          return undefined;
        }
        i++;
      }
      return result;
    }

    // Parse a quoted string member.
    const quote = value[i];
    if (quote !== '"' && quote !== "'") {
      return undefined; // Non-string member.
    }

    let member: string;

    if (quote === "'") {
      // Literal string: scan to next apostrophe, no escapes.
      i++;
      const start = i;
      while (i < value.length && value[i] !== "'") {
        i++;
      }
      if (i >= value.length) {
        return undefined; // Unterminated literal.
      }
      member = value.slice(start, i);
      if (!isValidTomlLiteralContent(member)) {
        return undefined;
      }
      i++; // Consume closing apostrophe.
    } else {
      // Basic string: backslash-aware scan to closing quote, then JSON.parse the full token.
      i++; // Skip opening quote.
      const tokenStart = i - 1;
      while (i < value.length) {
        if (value[i] === '\\') {
          i += 2; // Skip escaped character.
        } else if (value[i] === '"') {
          break;
        } else {
          i++;
        }
      }
      if (i >= value.length || value[i] !== '"') {
        return undefined; // Unterminated basic string.
      }
      i++; // Consume closing quote.
      const token = value.slice(tokenStart, i);
      try {
        const decoded = JSON.parse(token) as unknown;
        if (typeof decoded !== 'string') {
          return undefined;
        }
        member = decoded;
      } catch {
        return undefined;
      }
    }

    result.push(member);
    afterComma = false;

    // After member: skip whitespace, require ',' or ']'.
    while (i < value.length && (value[i] === ' ' || value[i] === '\t')) {
      i++;
    }
    if (i >= value.length) {
      return undefined; // Unterminated: EOF after member.
    }
    if (value[i] === ']') {
      i++;
      // After ']', allow only horizontal whitespace through EOF.
      while (i < value.length) {
        if (value[i] !== ' ' && value[i] !== '\t') {
          return undefined;
        }
        i++;
      }
      return result;
    }
    if (value[i] !== ',') {
      return undefined; // Missing separator.
    }
    i++; // Consume comma.
    afterComma = true;

    // After comma, allow a closing ']' (TOML v1.0 trailing comma) or another quoted member.
    while (i < value.length && (value[i] === ' ' || value[i] === '\t')) {
      i++;
    }
    if (i >= value.length) {
      return undefined; // Unterminated: EOF after comma.
    }
    if (value[i] === ']') {
      i++;
      while (i < value.length) {
        if (value[i] !== ' ' && value[i] !== '\t') {
          return undefined;
        }
        i++;
      }
      return result;
    }
    if (value[i] !== '"' && value[i] !== "'") {
      return undefined; // Missing member after comma.
    }
  }
}

function parseTomlStringArray(value: string): string[] | undefined {
  const trimmed = value.trim();

  // JSON-first path: all-basic arrays use existing JSON.parse semantics.
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) && parsed.every(item => typeof item === 'string')
      ? parsed
      : undefined;
  } catch {
    // Fall through to the literal/mixed-array fallback.
  }

  // Reject raw CR/LF before scanning (single-line arrays only).
  if (value.includes('\n') || value.includes('\r')) {
    return undefined;
  }

  return parseTomlStringArrayFallback(value);
}

function renderTomlBareKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : renderTomlString(key);
}

function parseTomlKey(value: string): string | undefined {
  const trimmed = value.trim();
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    return trimmed;
  }

  const parsed = parseTomlQuotedString(trimmed);
  return parsed && parsed.trim().length > 0 ? parsed : undefined;
}

function parseTomlDottedKey(value: string): string[] | undefined {
  const keys: string[] = [];
  let index = 0;

  const skipWhitespace = () => {
    while (value[index] === ' ' || value[index] === '\t') {
      index++;
    }
  };

  skipWhitespace();
  while (index < value.length) {
    const start = index;
    const quote = value[index];

    if (quote === '"') {
      index++;
      let closed = false;
      while (index < value.length) {
        if (value[index] === '\\') {
          index += 2;
        } else if (value[index++] === '"') {
          closed = true;
          break;
        }
      }
      if (!closed) {
        return undefined;
      }
    } else if (quote === "'") {
      index++;
      while (index < value.length && value[index] !== "'") {
        index++;
      }
      if (index >= value.length) {
        return undefined;
      }
      index++;
    } else {
      while (index < value.length && value[index] !== '.' && value[index] !== ' ' && value[index] !== '\t') {
        index++;
      }
    }

    const key = parseTomlKey(value.slice(start, index));
    if (!key) {
      return undefined;
    }
    keys.push(key);

    skipWhitespace();
    if (index === value.length) {
      return keys;
    }
    if (value[index] !== '.') {
      return undefined;
    }
    index++;
    skipWhitespace();
    if (index === value.length) {
      return undefined;
    }
  }

  return undefined;
}

function parseTomlTableHeader(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) {
    return undefined;
  }

  let quote: '"' | "'" | undefined;
  let escaped = false;
  let closingBracket = -1;
  for (let index = 1; index < trimmed.length; index++) {
    const character = trimmed[index];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (character === "'") {
        quote = undefined;
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ']') {
      closingBracket = index;
      break;
    }
  }

  if (closingBracket < 0 || (trimmed.slice(closingBracket + 1).trim() && !trimmed.slice(closingBracket + 1).trimStart().startsWith('#'))) {
    return undefined;
  }

  return parseTomlDottedKey(trimmed.slice(1, closingBracket));
}

function renderTomlStringMapInline(values: Record<string, string>): string {
  const entries = Object.entries(values)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${renderTomlBareKey(key)} = ${renderTomlString(value)}`);

  return `{ ${entries.join(', ')} }`;
}

function renderTomlEnvTable(env: Record<string, string>): string {
  return renderTomlStringMapInline(env);
}

function parseTomlEnvTable(value: string): Record<string, string> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return undefined;
  }

  const env: Record<string, string> = {};
  const inner = trimmed.slice(1, -1);
  const entryPattern = /((?:[A-Za-z0-9_-]+)|(?:"(?:\\.|[^"\\])*"))\s*=\s*(?:"((?:\\.|[^"\\])*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;

  while ((match = entryPattern.exec(inner)) !== null) {
    const key = parseTomlKey(match[1]);
    if (key) {
      env[key] = match[2] !== undefined ? unescapeTomlString(match[2]) : match[3];
    }
  }

  return Object.keys(env).length > 0 ? env : undefined;
}

function renderCodexServerBlock(name: string, entry: UnifiedMcpRegistryEntry): string {
  const lines = [`[mcp_servers.${name}]`];

  if (entry.command) {
    lines.push(`command = ${renderTomlString(entry.command)}`);
  }
  if (entry.args && entry.args.length > 0) {
    lines.push(`args = ${renderTomlStringArray(entry.args)}`);
  }
  if (entry.url) {
    lines.push(`url = ${renderTomlString(entry.url)}`);
  }
  // Note: Codex does not recognize the 'type' key and warns about it (issue #4899),
  // so we don't write it to the Codex TOML config. The type field is preserved
  // in Claude's JSON config (.claude.json).
  if (entry.env && Object.keys(entry.env).length > 0) {
    lines.push(`env = ${renderTomlEnvTable(entry.env)}`);
  }
  if (entry.timeout) {
    lines.push(`startup_timeout_sec = ${entry.timeout}`);
  }
  if (entry.headers && Object.keys(entry.headers).length > 0) {
    lines.push('', `[mcp_servers.${name}.headers]`);
    for (const [key, value] of Object.entries(entry.headers).sort(([left], [right]) => left.localeCompare(right))) {
      lines.push(`${renderTomlBareKey(key)} = ${renderTomlString(value)}`);
    }
  }

  return lines.join('\n');
}

export function stripManagedCodexBlock(content: string): string {
  // Markers match only as whole lines, so marker text inside a value or a comment cannot start or end the block.
  const managedBlockPattern = new RegExp(
    `^[ \\t]*${MANAGED_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t\\r]*$[\\s\\S]*?^[ \\t]*${MANAGED_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t\\r]*$\\n?`,
    'gm',
  );

  return content.replace(managedBlockPattern, '').trimEnd();
}

function parseCodexMcpServerNames(content: string): Set<string> {
  const names = new Set<string>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const tableKeys = parseTomlTableHeader(line);
    if (tableKeys?.[0] === 'mcp_servers' && tableKeys.length >= 2) {
      const name = tableKeys[1];
      if (CODEX_MCP_SERVER_NAME_PATTERN.test(name)) {
        names.add(name);
      }
    }
  }

  return names;
}

export function renderManagedCodexMcpBlock(registry: UnifiedMcpRegistry): string {
  const names = Object.keys(registry);
  if (names.length === 0) {
    return '';
  }

  const blocks = names.map(name => renderCodexServerBlock(name, registry[name]));
  return [MANAGED_START, '', ...blocks.flatMap((block, index) => index === 0 ? [block] : ['', block]), '', MANAGED_END].join('\n');
}

export function syncCodexConfigToml(
  existingContent: string,
  registry: UnifiedMcpRegistry,
): { content: string; changed: boolean; skipped: string[] } {
  const base = stripManagedCodexBlock(existingContent);
  const existingServerNames = parseCodexMcpServerNames(base);
  const manual = parseCodexMcpRegistryEntries(base);
  // A manual table that equals the registry entry is in sync, so it is not skipped; only a table that differs is.
  const skipped = Object.keys(registry).filter((name) => {
    if (!CODEX_MCP_SERVER_NAME_PATTERN.test(name) || !existingServerNames.has(name)) return false;
    const normalized = normalizeRegistryEntry(registry[name]);
    const codexEntry = manual.entries[name];
    return !(normalized && codexEntry && codexEntriesEqual(codexEntry, normalized, manual.typeFieldsPresent.has(name), manual.unsupportedNames.has(name)));
  });
  const managedRegistry = Object.fromEntries(
    Object.entries(registry).filter(([name]) => (
      CODEX_MCP_SERVER_NAME_PATTERN.test(name) && !existingServerNames.has(name)
    ))
  );
  const managedBlock = renderManagedCodexMcpBlock(managedRegistry);
  const nextContent = managedBlock
    ? `${base ? `${base}\n\n` : ''}${managedBlock}\n`
    : (base ? `${base}\n` : '');

  return {
    content: nextContent,
    changed: nextContent !== existingContent,
    skipped,
  };
}

export interface ParsedCodexMcpRegistry {
  entries: UnifiedMcpRegistry;
  typeFieldsPresent: Set<string>;
  /** Servers whose env table exists but could not be read in full. */
  unreadableEnv: Set<string>;
  /** Per server, the Codex keys (and tables) the registry format does not carry; they are not in `entries`. */
  droppedFields: Map<string, string[]>;
  /** Names whose manual table holds a key the registry does not model (such as enabled = false): never in sync. */
  unsupportedNames: Set<string>;
}

/** Keys of a Codex server table that the unified registry carries. Any other key is reported in droppedFields. */
const CARRIED_CODEX_SERVER_KEYS = new Set(['command', 'args', 'url', 'type', 'env', 'headers', 'startup_timeout_sec']);

type TomlMultilineDelimiter = '"""' | "'''";

function hasClosingTomlMultilineString(value: string, delimiter: TomlMultilineDelimiter): boolean {
  let escaped = false;
  for (let index = delimiter.length; index <= value.length - delimiter.length; index++) {
    if (delimiter === '"""') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (value[index] === '\\') {
        escaped = true;
        continue;
      }
    }
    if (value.startsWith(delimiter, index)) {
      return true;
    }
  }
  return false;
}

// Drops a trailing "# comment" that sits outside quotes; a "#" inside a string is kept.
function stripTomlTrailingComment(value: string): string {
  let quote: '"' | "'" | undefined;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote === '"') {
      if (char === '\\') {
        index++;
      } else if (char === '"') {
        quote = undefined;
      }
    } else if (quote === "'") {
      if (char === "'") {
        quote = undefined;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '#') {
      return value.slice(0, index).trimEnd();
    }
  }
  return value;
}

export function parseCodexMcpRegistryEntries(content: string): ParsedCodexMcpRegistry {
  const entries: UnifiedMcpRegistry = {};
  const typeFieldsPresent = new Set<string>();
  const unreadableEnv = new Set<string>();
  const droppedFields = new Map<string, string[]>();
  const dropField = (server: string, field: string) => {
    const fields = droppedFields.get(server) ?? [];
    if (!fields.includes(field)) fields.push(field);
    droppedFields.set(server, fields);
  };
  const unsupportedNames = new Set<string>();
  const lines = content.split(/\r?\n/);
  let currentName: string | null = null;
  let currentEntry: UnifiedMcpRegistryEntry = {};
  let currentSection: 'server' | 'headers' | 'env' | null = null;

  const flushCurrent = () => {
    if (!currentName) return;
    const normalized = normalizeRegistryEntry(currentEntry);
    if (normalized) {
      entries[currentName] = normalized;
    }
    currentName = null;
    currentEntry = {};
    currentSection = null;
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const rawLine = lines[lineIndex];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const tableKeys = parseTomlTableHeader(line);
    if (tableKeys) {
      const name = tableKeys[0] === 'mcp_servers' ? tableKeys[1] : undefined;
      if (name && CODEX_MCP_SERVER_NAME_PATTERN.test(name) && tableKeys.length === 3 && (tableKeys[2] === 'headers' || tableKeys[2] === 'env')) {
        // A subtable may come before its server table, so keep the entry while the name stays the same.
        if (!currentName || currentName !== name) {
          flushCurrent();
          currentName = name;
          currentEntry = {};
        }
        currentSection = tableKeys[2] === 'env' ? 'env' : 'headers';
      } else if (name && CODEX_MCP_SERVER_NAME_PATTERN.test(name) && tableKeys.length === 2) {
        if (currentName !== name) {
          flushCurrent();
          currentName = name;
          currentEntry = {};
        }
        currentSection = 'server';
      } else {
        // A subtable of a server other than env and headers holds keys this parser does not model: the server is never in sync.
        if (name && CODEX_MCP_SERVER_NAME_PATTERN.test(name) && tableKeys.length > 2) unsupportedNames.add(name);
        flushCurrent();
        // A table of a server that the registry does not carry (for example [mcp_servers.x.oauth]) is reported as a whole.
        if (name && CODEX_MCP_SERVER_NAME_PATTERN.test(name) && tableKeys.length >= 3) dropField(name, `[${tableKeys.slice(2).join('.')}]`);
      }
      continue;
    }

    if (line.startsWith('[[')) {
      // An array of tables under a server is not modelled either. The server name is bare or quoted: [[mcp_servers.x.tools]], [[mcp_servers."x".tools]].
      const arrayMatch = /^\[\[mcp_servers\.(?:"([^"]+)"|([A-Za-z0-9_-]+))[.\]\s]/.exec(line);
      const arrayName = arrayMatch?.[1] ?? arrayMatch?.[2];
      if (arrayName && CODEX_MCP_SERVER_NAME_PATTERN.test(arrayName)) {
        unsupportedNames.add(arrayName);
        dropField(arrayName, stripTomlTrailingComment(line));
      }
      flushCurrent();
      continue;
    }

    if (!currentName || !currentSection) {
      continue;
    }

    const [rawKey, ...rawValueParts] = line.split('=');
    if (!rawKey || rawValueParts.length === 0) {
      continue;
    }

    const key = parseTomlKey(rawKey);
    if (!key) {
      // A dotted key (env.EXTRA = "1") is not modelled: the server it sits in is never in sync, and the key is reported.
      unsupportedNames.add(currentName);
      dropField(currentName, currentSection === 'server' ? rawKey.trim() : `${currentSection}.${rawKey.trim()}`);
      continue;
    }
    let value = rawValueParts.join('=').trim();
    const multilineDelimiter: TomlMultilineDelimiter | undefined = value.startsWith('"""')
      ? '"""'
      : value.startsWith("'''")
        ? "'''"
        : undefined;
    if (multilineDelimiter && !hasClosingTomlMultilineString(value, multilineDelimiter)) {
      while (lineIndex + 1 < lines.length && !hasClosingTomlMultilineString(value, multilineDelimiter)) {
        value += `\n${lines[++lineIndex]}`;
      }
    } else if (!multilineDelimiter) {
      value = stripTomlTrailingComment(value);
    }

    if (currentSection === 'server' && key === 'args' && value.startsWith('[')) {
      // A TOML array may span lines: join the lines up to the closing bracket, or up to the next table header.
      while (!value.includes(']') && lineIndex + 1 < lines.length && !lines[lineIndex + 1].trim().startsWith('[')) {
        value += `\n${lines[++lineIndex]}`;
      }
    }

    if (currentSection === 'headers') {
      const parsed = parseTomlQuotedString(value);
      if (parsed !== undefined) {
        currentEntry.headers = { ...(currentEntry.headers ?? {}), [key]: parsed };
      }
    } else if (currentSection === 'env') {
      const parsed = parseTomlQuotedString(value);
      if (parsed === undefined) {
        unreadableEnv.add(currentName);
      } else {
        currentEntry.env = { ...(currentEntry.env ?? {}), [key]: parsed };
      }
    } else if (key === 'command') {
      const parsed = parseTomlQuotedString(value);
      if (parsed) currentEntry.command = parsed;
    } else if (key === 'args') {
      // Line breaks between elements are whitespace in a TOML array; a string cannot hold one.
      const parsed = parseTomlStringArray(value.replace(/\r?\n/g, ' '));
      if (parsed) {
        currentEntry.args = parsed;
      } else {
        // An args value that cannot be read is reported, so the server is not imported without it.
        dropField(currentName, key);
      }
    } else if (key === 'url') {
      const parsed = parseTomlQuotedString(value);
      if (parsed) currentEntry.url = parsed;
    } else if (key === 'type') {
      typeFieldsPresent.add(currentName);
      const parsed = parseTomlQuotedString(value);
      if (parsed) currentEntry.type = parsed;
    } else if (key === 'env') {
      const parsed = parseTomlEnvTable(value);
      if (parsed) {
        currentEntry.env = parsed;
      } else {
        unreadableEnv.add(currentName);
      }
    } else if (key === 'headers') {
      const parsed = parseTomlEnvTable(value);
      if (parsed) currentEntry.headers = parsed;
    } else if (key === 'startup_timeout_sec') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) currentEntry.timeout = parsed;
    } else {
      unsupportedNames.add(currentName);
    }
    if (currentSection === 'server' && !CARRIED_CODEX_SERVER_KEYS.has(key)) {
      dropField(currentName, key);
    }
  }

  flushCurrent();
  return {
    entries: Object.fromEntries(Object.entries(entries).sort(([left], [right]) => left.localeCompare(right))),
    typeFieldsPresent,
    unreadableEnv,
    droppedFields,
    unsupportedNames,
  };
}

export function syncUnifiedMcpRegistryTargets(
  settings: Record<string, unknown>,
  explicitNames: readonly string[] = [],
): { settings: Record<string, unknown>; result: UnifiedMcpRegistrySyncResult } {
  const registryPath = getUnifiedMcpRegistryPath();
  const claudeConfigPath = getClaudeMcpConfigPath();
  const codexConfigPath = getCodexConfigPath();
  const existingRegistryPath = findExistingUnifiedMcpRegistryPath();
  // A registry or Claude config that exists but is not valid JSON must stay untouched: read as {}, it would delete managed servers.
  const registryReadable = !existingRegistryPath || isReadableJsonFile(existingRegistryPath);
  const claudeConfigReadable = !existsSync(claudeConfigPath) || isReadableClaudeConfig(claudeConfigPath);
  const claudeWritable = registryReadable && claudeConfigReadable;
  const unreadablePaths = [
    ...(!registryReadable && existingRegistryPath ? [existingRegistryPath] : []),
    ...(claudeConfigReadable ? [] : [claudeConfigPath]),
  ];
  const currentClaudeConfig = readJsonObject(claudeConfigPath);
  const currentClaudeServerNames = Object.keys(extractClaudeMcpRegistry(currentClaudeConfig));
  const managedServerState = readManagedServerState(claudeConfigPath, currentClaudeServerNames);
  const managedServerNames = getManagedServerNamesForClaudeConfig(managedServerState, claudeConfigPath);
  const rawLegacyServers = settings.mcpServers;
  const legacyClaudeServers: Record<string, unknown> = isRecord(rawLegacyServers) ? rawLegacyServers : {};
  const claudeConfigForBootstrap = currentClaudeServerNames.length > 0
    ? currentClaudeConfig
    : settings;
  const registryState = loadOrBootstrapRegistry(claudeConfigForBootstrap);
  // Changes made in the Claude config since the last sync reach the registry first. They need a readable Claude config whose
  // mcpServers is an object, a registry file on disk, and a recorded last sync; otherwise the registry wins as before.
  // A name the caller writes itself (explicitNames) keeps the registry entry it wrote.
  const syncedDigests = managedServerState.syncedByClaudeConfig.get(resolve(claudeConfigPath));
  const claudeChanges: ClaudeChanges = claudeWritable && isRecord(currentClaudeConfig.mcpServers) && syncedDigests
    && registryState.registryExists && !registryState.bootstrappedFromClaude
    ? pullClaudeChangesIntoRegistry(registryState.registry, currentClaudeServersOf(currentClaudeConfig, legacyClaudeServers), syncedDigests, new Set(explicitNames))
    : { pulled: [], conflicts: [] };
  if (claudeChanges.pulled.length > 0) {
    writePulledRegistryEntries(registryState.registry, claudeChanges.pulled);
  }
  const registry = hostRegistry(registryState.registry);
  const serverNames = Object.keys(registry);

  // Legacy settings.mcpServers leave settings.json only once they are merged into .claude.json.
  const cleanedSettings = claudeWritable
    ? applyRegistryToClaudeSettings(settings)
    : { settings, changed: false };
  const claude = syncClaudeMcpConfig(currentClaudeConfig, registry, managedServerNames, legacyClaudeServers);

  const claudeNeedsWrite = claudeWritable && claude.changed;
  if (claudeNeedsWrite) {
    ensureParentDir(claudeConfigPath);
    writeMcpFileSync(claudeConfigPath, JSON.stringify(claude.claudeConfig, null, 2), false);
  }

  let codexChanged = false;
  const currentCodexConfig = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf-8') : '';
  const nextCodexConfig = syncCodexConfigToml(currentCodexConfig, registry);
  if (registryReadable && nextCodexConfig.changed) {
    ensureParentDir(codexConfigPath);
    writeMcpFileSync(codexConfigPath, nextCodexConfig.content, false);
    codexChanged = true;
  }

  if (
    claudeWritable
    && (
      registryState.registryExists
      || Object.keys(legacyClaudeServers).length > 0
      || managedServerState.serverNames.length > 0
      || managedServerNames.length > 0
    )
  ) {
    const writtenServers = isRecord(claude.claudeConfig.mcpServers) ? claude.claudeConfig.mcpServers : {};
    const digests: Record<string, SyncedServerDigests> = {};
    for (const name of serverNames) {
      digests[name] = { registry: digestEntry(registryState.registry[name]), claude: digestEntry(writtenServers[name]) };
    }
    writeManagedServerState(managedServerState, claudeConfigPath, serverNames, digests);
  }

  return {
    settings: cleanedSettings.settings,
    result: {
      registryPath,
      claudeConfigPath,
      codexConfigPath,
      registryExists: registryState.registryExists,
      bootstrappedFromClaude: registryState.bootstrappedFromClaude,
      serverNames,
      claudeChanged: cleanedSettings.changed || claudeNeedsWrite,
      codexChanged,
      unreadablePaths,
      codexSkippedNames: nextCodexConfig.skipped,
      ...(claudeChanges.conflicts.length > 0 ? { claudeConflictNotice: describeClaudeConflicts(claudeChanges.conflicts) } : {}),
    },
  };
}

/**
 * The unified registry as the next sync reads it: the registry file when it
 * exists, otherwise the Claude MCP servers the first sync would bootstrap from.
 */
export function readUnifiedMcpRegistry(): UnifiedMcpRegistry {
  for (const registryPath of getUnifiedMcpRegistryPathCandidates()) {
    if (existsSync(registryPath)) {
      return loadRegistryFromDisk(registryPath);
    }
  }
  return extractClaudeMcpRegistry(readJsonObject(getClaudeMcpConfigPath()));
}

/**
 * readUnifiedMcpRegistry for a caller that reads the registry before a write: a registry file that exists but is not valid JSON
 * throws. The error names the file and does not quote it, because the file can hold secrets.
 */
export function readUnifiedMcpRegistryStrict(): UnifiedMcpRegistry {
  return normalizeRegistry(readUnifiedMcpRegistryRawStrict());
}

/**
 * The registry as the file holds it, every key kept, for a write that changes only the entries it adds. Without a registry file,
 * the Claude MCP servers the first sync would bootstrap from.
 */
export function readUnifiedMcpRegistryRawStrict(): Record<string, unknown> {
  for (const registryPath of getUnifiedMcpRegistryPathCandidates()) {
    if (existsSync(registryPath)) return readRawRegistryFileStrict(registryPath);
  }
  return extractClaudeMcpRegistry(readJsonObject(getClaudeMcpConfigPath()));
}

/** Writes the unified registry file atomically; `syncUnifiedMcpRegistryTargets` applies it to the hosts. */
export function writeUnifiedMcpRegistry(registry: Record<string, unknown>): void {
  const registryPath = getUnifiedMcpRegistryPath();
  ensureParentDir(registryPath);
  atomicWriteJsonSync(registryPath, registry);
}

/**
 * The targets that already hold an entry under this name which differs from `entry`: "Claude" for the Claude MCP config,
 * "Codex" for the Codex config. Each one is compared as the sync reads it, so an identical entry is not a difference.
 */
export function getUnifiedMcpTargetMismatches(name: string, entry: UnifiedMcpRegistryEntry): string[] {
  const normalized = normalizeRegistryEntry(entry);
  if (!normalized) return [];
  const mismatches: string[] = [];
  const claudeEntry = extractClaudeMcpRegistry(readJsonObject(getClaudeMcpConfigPath()))[name];
  if (claudeEntry && !entriesEqual(withoutStdioType(claudeEntry), withoutStdioType(normalized))) mismatches.push('Claude');
  const codexConfigPath = getCodexConfigPath();
  if (existsSync(codexConfigPath)) {
    const codex = parseCodexMcpRegistryEntries(readFileSync(codexConfigPath, 'utf-8'));
    const codexEntry = codex.entries[name];
    if (codexEntry && !codexEntriesEqual(codexEntry, normalized, codex.typeFieldsPresent.has(name), codex.unsupportedNames.has(name))) mismatches.push('Codex');
  }
  return mismatches;
}

/** The registry entry with this name, as the registry file holds it, or undefined when there is none. */
export function getUnifiedMcpRegistryEntry(name: string): UnifiedMcpRegistryEntry | undefined {
  const existingPath = getUnifiedMcpRegistryPathCandidates().find((candidate) => existsSync(candidate));
  if (!existingPath) return undefined;
  const registry = readRawRegistryFileStrict(existingPath);
  return Object.prototype.hasOwnProperty.call(registry, name)
    ? (registry[name] as UnifiedMcpRegistryEntry)
    : undefined;
}

/**
 * Adds or replaces one entry in the unified MCP registry and syncs the Claude
 * and Codex targets from it. Like `omc setup`, the registry is bootstrapped from
 * the Claude config when the registry file does not exist yet.
 */
export function addUnifiedMcpRegistryEntry(
  name: string,
  entry: UnifiedMcpRegistryEntry,
): UnifiedMcpRegistrySyncResult {
  // Checked before any read or write, so a refused entry leaves every file as it was.
  if (!CODEX_MCP_SERVER_NAME_PATTERN.test(name)) {
    throw new Error(`MCP server name "${name}" must use only letters, digits, "-" and "_". Nothing was written.`);
  }
  const normalized = normalizeRegistryEntry(entry);
  if (!normalized) {
    throw new Error(`MCP entry ${name} needs a command or a url. Nothing was written.`);
  }
  const registry = loadRegistryForWrite();
  return writeRegistryAndSync({ ...registry, [name]: normalized }, name);
}

/**
 * Removes one entry from the unified MCP registry and syncs the Claude and Codex
 * targets, so the server leaves both. The caller checks that the entry exists.
 */
export function removeUnifiedMcpRegistryEntry(name: string): UnifiedMcpRegistrySyncResult {
  const registry = loadRegistryForWrite();
  delete registry[name];
  return writeRegistryAndSync(registry, name);
}

/**
 * Whether the registry holds this name, read the way the add and remove functions read it and without writing: the
 * registry file as written (a corrupt file throws), or the Claude config the registry would be bootstrapped from.
 */
export function hasUnifiedMcpRegistryEntry(name: string): boolean {
  const claudeConfigPath = getClaudeMcpConfigPath();
  const existingPath = getUnifiedMcpRegistryPathCandidates().find((candidate) => existsSync(candidate));
  if (!existingPath) assertClaudeConfigBootstrappable(claudeConfigPath);
  const registry = existingPath
    ? readRawRegistryFileStrict(existingPath)
    : extractClaudeMcpRegistry(readJsonObject(claudeConfigPath));
  return Object.hasOwn(registry, name);
}

/** Whether the Claude MCP config still holds a server with this name. A server that the registry does not manage stays there. */
export function claudeMcpConfigHasServer(name: string): boolean {
  const servers = readJsonObject(getClaudeMcpConfigPath()).mcpServers;
  return servers !== null && typeof servers === 'object' && !Array.isArray(servers) && Object.hasOwn(servers, name);
}

/**
 * A corrupt Claude config cannot bootstrap the registry: read as {} it would bootstrap an empty one, so the bootstrap stops here.
 */
function assertClaudeConfigBootstrappable(claudeConfigPath: string): void {
  if (existsSync(claudeConfigPath) && !isReadableClaudeConfig(claudeConfigPath)) {
    throw new Error(`Claude config ${claudeConfigPath} is not valid JSON, so the registry cannot be bootstrapped from it; fix or remove it. Nothing was written.`);
  }
}

/**
 * The registry an add or remove starts from. An existing registry is written back as parsed, never normalized:
 * normalizing would drop entries the sync cannot use and this write would then erase them. A file that is not a
 * JSON object is an error, not an empty registry.
 */
function loadRegistryForWrite(): Record<string, unknown> {
  const claudeConfigPath = getClaudeMcpConfigPath();
  const existingPath = getUnifiedMcpRegistryPathCandidates().find((candidate) => existsSync(candidate));
  // The first add bootstraps the registry from the Claude config, so it stops before anything is written when that config is corrupt.
  if (!existingPath) assertClaudeConfigBootstrappable(claudeConfigPath);
  const currentClaudeConfig = readJsonObject(claudeConfigPath);
  const hasClaudeServers = Object.keys(extractClaudeMcpRegistry(currentClaudeConfig)).length > 0;
  return existingPath
    ? readRawRegistryFileStrict(existingPath)
    : loadOrBootstrapRegistry(hasClaudeServers ? currentClaudeConfig : {}).registry;
}

function writeRegistryAndSync(registry: Record<string, unknown>, changedName?: string): UnifiedMcpRegistrySyncResult {
  const registryPath = getUnifiedMcpRegistryPath();
  ensureParentDir(registryPath);
  writeMcpFileSync(registryPath, JSON.stringify(registry, null, 2), true);
  return syncUnifiedMcpRegistryTargets({}, changedName === undefined ? [] : [changedName]).result;
}

export interface UnifiedMcpEntryLocation {
  target: 'registry' | 'claude' | 'codex';
  path: string;
}

/**
 * The files that already hold an entry under this name. An add overwrites it in the OMC registry and in the Claude config;
 * a manual `[mcp_servers.<name>]` table in the Codex config is kept, so the add does not reach Codex.
 */
export function findUnifiedMcpEntryLocations(name: string): UnifiedMcpEntryLocation[] {
  const locations: UnifiedMcpEntryLocation[] = [];
  if (getUnifiedMcpRegistryEntry(name) !== undefined) {
    locations.push({ target: 'registry', path: findExistingUnifiedMcpRegistryPath() ?? getUnifiedMcpRegistryPath() });
  }
  const claudeConfigPath = getClaudeMcpConfigPath();
  const claudeServers = readJsonObject(claudeConfigPath).mcpServers as Record<string, unknown> | undefined;
  if (claudeServers && Object.prototype.hasOwnProperty.call(claudeServers, name)) {
    locations.push({ target: 'claude', path: claudeConfigPath });
  }
  const codexConfigPath = getCodexConfigPath();
  if (existsSync(codexConfigPath)) {
    const manualNames = parseCodexMcpServerNames(stripManagedCodexBlock(readFileSync(codexConfigPath, 'utf-8')));
    if (manualNames.has(name)) locations.push({ target: 'codex', path: codexConfigPath });
  }
  return locations;
}

function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }

  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function isReadableJsonFile(path: string): boolean {
  try {
    JSON.parse(readFileSync(path, 'utf-8'));
    return true;
  } catch {
    return false;
  }
}

/** An empty or whitespace-only Claude config holds no servers, so it is read like a missing file. */
function isReadableClaudeConfig(path: string): boolean {
  try {
    if (readFileSync(path, 'utf-8').trim() === '') return true;
  } catch {
    return false;
  }
  return isReadableJsonFile(path);
}

// The same first-existing lookup that loadOrBootstrapRegistry uses, so sync and inspect read the same file.
export function findExistingUnifiedMcpRegistryPath(): string | undefined {
  return getUnifiedMcpRegistryPathCandidates().find(candidate => existsSync(candidate));
}

export function inspectUnifiedMcpRegistrySync(): UnifiedMcpRegistryStatus {
  const existingRegistryPath = findExistingUnifiedMcpRegistryPath();
  const registryPath = existingRegistryPath ?? getUnifiedMcpRegistryPath();
  const claudeConfigPath = getClaudeMcpConfigPath();
  const codexConfigPath = getCodexConfigPath();

  if (!existingRegistryPath) {
    return {
      registryPath,
      claudeConfigPath,
      codexConfigPath,
      registryExists: false,
      serverNames: [],
      claudeMissing: [],
      claudeMismatched: [],
      codexMissing: [],
      codexMismatched: [],
    };
  }

  const registry = hostRegistry(loadRegistryFromDisk(existingRegistryPath));
  const serverNames = Object.keys(registry);
  const claudeSettings = readJsonObject(claudeConfigPath);
  const claudeEntries = extractClaudeMcpRegistry(claudeSettings);
  const codexRegistry = existsSync(codexConfigPath)
    ? parseCodexMcpRegistryEntries(readFileSync(codexConfigPath, 'utf-8'))
    : { entries: {} as UnifiedMcpRegistry, typeFieldsPresent: new Set<string>(), unreadableEnv: new Set<string>(), droppedFields: new Map<string, string[]>(), unsupportedNames: new Set<string>() };
  const codexEntries = codexRegistry.entries;

  const claudeMissing: string[] = [];
  const claudeMismatched: string[] = [];
  const codexMissing: string[] = [];
  const codexMismatched: string[] = [];

  for (const [name, entry] of Object.entries(registry)) {
    if (!claudeEntries[name]) {
      claudeMissing.push(name);
    } else if (!entriesEqual(claudeEntries[name], entry)) {
      claudeMismatched.push(name);
    }

    if (!codexEntries[name]) {
      codexMissing.push(name);
    } else if (!codexEntriesEqual(codexEntries[name], entry, codexRegistry.typeFieldsPresent.has(name), codexRegistry.unsupportedNames.has(name))) {
      codexMismatched.push(name);
    }
  }

  return {
    registryPath,
    claudeConfigPath,
    codexConfigPath,
    registryExists: true,
    serverNames,
    claudeMissing,
    claudeMismatched,
    codexMissing,
    codexMismatched,
  };
}
