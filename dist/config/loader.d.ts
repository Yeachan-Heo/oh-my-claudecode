/**
 * Configuration Loader
 *
 * Handles loading and merging configuration from multiple sources:
 * - User config: ~/.config/claude-omc/config.jsonc
 * - Project config: .claude/omc.jsonc
 * - Environment variables
 */
import type { PluginConfig } from "../shared/types.js";
/**
 * Default configuration.
 *
 * Model IDs are resolved from environment variables (OMC_MODEL_HIGH,
 * OMC_MODEL_MEDIUM, OMC_MODEL_LOW) with built-in fallbacks.
 * User/project config files can further override via deepMerge.
 *
 * Note: env vars for external model defaults (OMC_CODEX_DEFAULT_MODEL,
 * OMC_GEMINI_DEFAULT_MODEL) are read lazily in loadEnvConfig() to avoid
 * capturing stale values at module load time.
 */
export declare function buildDefaultConfig(): PluginConfig;
export declare const DEFAULT_CONFIG: PluginConfig;
/**
 * Configuration file locations
 */
export declare function getConfigPaths(workingDirectory?: string): {
    user: string;
    project: string;
};
/** verify-pr evidence target. Read from the user config only: a project config must not redirect uploads. */
export interface UserVerifyPrConfig {
    assetsRepo?: string;
    assetsBranch?: string;
}
export declare function readUserVerifyPrConfig(): UserVerifyPrConfig;
/**
 * Load and parse a JSONC file
 */
export declare function loadJsoncFile(path: string): PluginConfig | null;
/**
 * Deep merge two objects
 */
export declare function deepMerge<T extends object>(target: T, source: Partial<T>): T;
/**
 * Load configuration from environment variables
 */
export declare function loadEnvConfig(): Partial<PluginConfig>;
export declare function validateTeamConfig(config: PluginConfig): void;
/** Validate the closed v1 workflow block without changing legacy config validation. */
export declare function validateAutopilotWorkflows(config: unknown, source: string): void;
export declare function validateAutopilotConfig(config: PluginConfig): void;
/**
 * Register the custom providers for a team directory. Recovery owners, service repair and scale-up
 * run in processes that never started the team, so they call this before they resolve a provider.
 * Only the user config is read, and only when the switch is on: an error in any other section or in
 * the project file must not stop recovery, repair, scale-up or the Stop hook.
 */
export declare function registerTeamCustomProviders(teamCwd: string): void;
/** Load and merge all configuration sources */
export declare function loadConfig(workingDirectory?: string): PluginConfig;
export declare function compactOmcStartupGuidance(content: string): string;
/**
 * Find and load AGENTS.md or CLAUDE.md files for context injection
 */
export declare function findContextFiles(startDir?: string): string[];
/**
 * Load context from AGENTS.md/CLAUDE.md files
 */
export declare function loadContextFromFiles(files: string[]): string;
