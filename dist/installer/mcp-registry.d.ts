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
export declare function getUnifiedMcpRegistryPath(): string;
export declare function getUnifiedMcpRegistryStatePath(): string;
/**
 * Whether a resolved config dir is the default ~/.claude. Claude Code treats any
 * explicit CLAUDE_CONFIG_DIR as a custom profile, even one naming ~/.claude, so
 * `omc launch` unsets CLAUDE_CONFIG_DIR for this dir.
 */
export declare function isDefaultClaudeConfigDirPath(configDir: string): boolean;
/**
 * The .claude.json that holds Claude Code's user-scoped MCP servers for a config
 * dir. Claude Code reads join(CLAUDE_CONFIG_DIR || homedir(), '.claude.json'), so
 * a profile keeps its own file. The default ~/.claude keeps ~/.claude.json even
 * when CLAUDE_CONFIG_DIR names it, because `omc launch` unsets the variable for
 * that dir and its sessions read ~/.claude.json.
 */
export declare function getClaudeJsonPathForConfigDir(configDir: string): string;
/**
 * The Claude MCP config for a config dir: CLAUDE_MCP_CONFIG_PATH when it is set,
 * otherwise the .claude.json Claude Code reads for that dir. `omc setup` syncs
 * the registry into it, `omc doctor conflicts` checks it, and `omc launch` seeds
 * its runtime mcpServers from it.
 */
export declare function getClaudeMcpConfigPath(configDir?: string): string;
export declare function getCodexConfigPath(): string;
export declare function extractClaudeMcpRegistry(settings: Record<string, unknown>): UnifiedMcpRegistry;
export declare function stripRetiredTeamMcpServers<T extends Record<string, unknown>>(settings: T): {
    settings: T;
    changed: boolean;
};
/**
 * Whether the extension manager is on (OMC_EXT_MANAGER=1). Defined here, not in mcp/ext-manager.ts: that module loads the
 * MCP SDK, and this one is loaded by the plugin HUD, which must run without node_modules.
 */
export declare function isExtManagerEnabled(env?: Record<string, string | undefined>): boolean;
/** The unified registry as it is on disk, without bootstrapping from the Claude config. Empty when there is no file. */
export declare function loadUnifiedMcpRegistry(): UnifiedMcpRegistry;
export declare function applyRegistryToClaudeSettings(settings: Record<string, unknown>): {
    settings: Record<string, unknown>;
    changed: boolean;
};
export declare function stripManagedCodexBlock(content: string): string;
export declare function renderManagedCodexMcpBlock(registry: UnifiedMcpRegistry): string;
export declare function syncCodexConfigToml(existingContent: string, registry: UnifiedMcpRegistry): {
    content: string;
    changed: boolean;
    skipped: string[];
};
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
export declare function parseCodexMcpRegistryEntries(content: string): ParsedCodexMcpRegistry;
export declare function syncUnifiedMcpRegistryTargets(settings: Record<string, unknown>, explicitNames?: readonly string[]): {
    settings: Record<string, unknown>;
    result: UnifiedMcpRegistrySyncResult;
};
/**
 * The unified registry as the next sync reads it: the registry file when it
 * exists, otherwise the Claude MCP servers the first sync would bootstrap from.
 */
export declare function readUnifiedMcpRegistry(): UnifiedMcpRegistry;
/**
 * readUnifiedMcpRegistry for a caller that reads the registry before a write: a registry file that exists but is not valid JSON
 * throws. The error names the file and does not quote it, because the file can hold secrets.
 */
export declare function readUnifiedMcpRegistryStrict(): UnifiedMcpRegistry;
/**
 * The registry as the file holds it, every key kept, for a write that changes only the entries it adds. Without a registry file,
 * the Claude MCP servers the first sync would bootstrap from.
 */
export declare function readUnifiedMcpRegistryRawStrict(): Record<string, unknown>;
/** Writes the unified registry file atomically; `syncUnifiedMcpRegistryTargets` applies it to the hosts. */
export declare function writeUnifiedMcpRegistry(registry: Record<string, unknown>): void;
/**
 * The targets that already hold an entry under this name which differs from `entry`: "Claude" for the Claude MCP config,
 * "Codex" for the Codex config. Each one is compared as the sync reads it, so an identical entry is not a difference.
 */
export declare function getUnifiedMcpTargetMismatches(name: string, entry: UnifiedMcpRegistryEntry): string[];
/** The registry entry with this name, as the registry file holds it, or undefined when there is none. */
export declare function getUnifiedMcpRegistryEntry(name: string): UnifiedMcpRegistryEntry | undefined;
/**
 * Adds or replaces one entry in the unified MCP registry and syncs the Claude
 * and Codex targets from it. Like `omc setup`, the registry is bootstrapped from
 * the Claude config when the registry file does not exist yet.
 */
export declare function addUnifiedMcpRegistryEntry(name: string, entry: UnifiedMcpRegistryEntry): UnifiedMcpRegistrySyncResult;
/**
 * Removes one entry from the unified MCP registry and syncs the Claude and Codex
 * targets, so the server leaves both. The caller checks that the entry exists.
 */
export declare function removeUnifiedMcpRegistryEntry(name: string): UnifiedMcpRegistrySyncResult;
/**
 * Whether the registry holds this name, read the way the add and remove functions read it and without writing: the
 * registry file as written (a corrupt file throws), or the Claude config the registry would be bootstrapped from.
 */
export declare function hasUnifiedMcpRegistryEntry(name: string): boolean;
/** Whether the Claude MCP config still holds a server with this name. A server that the registry does not manage stays there. */
export declare function claudeMcpConfigHasServer(name: string): boolean;
export interface UnifiedMcpEntryLocation {
    target: 'registry' | 'claude' | 'codex';
    path: string;
}
/**
 * The files that already hold an entry under this name. An add overwrites it in the OMC registry and in the Claude config;
 * a manual `[mcp_servers.<name>]` table in the Codex config is kept, so the add does not reach Codex.
 */
export declare function findUnifiedMcpEntryLocations(name: string): UnifiedMcpEntryLocation[];
export declare function findExistingUnifiedMcpRegistryPath(): string | undefined;
export declare function inspectUnifiedMcpRegistrySync(): UnifiedMcpRegistryStatus;
