/**
 * OMC HUD - State Management
 *
 * Manages HUD state file for background task tracking.
 * Follows patterns from ultrawork-state.
 */
import type { OmcHudState, BackgroundTask, HudConfig } from "./types.js";
/**
 * Read HUD state from disk (checks new local and legacy local only)
 */
export declare function readHudState(directory?: string, sessionId?: string): OmcHudState | null;
/**
 * Write HUD state to disk (local only)
 */
export declare function writeHudState(state: OmcHudState, directory?: string, sessionId?: string): boolean;
/**
 * Create a new empty HUD state
 */
export declare function createEmptyHudState(): OmcHudState;
/**
 * Get running background tasks from state
 */
export declare function getRunningTasks(state: OmcHudState | null): BackgroundTask[];
/**
 * Get background task count string (e.g., "3/5")
 */
export declare function getBackgroundTaskCount(state: OmcHudState | null): {
    running: number;
    max: number;
};
/**
 * Read HUD configuration from disk.
 * Priority: settings.json > hud-config.json (legacy) > defaults
 */
export declare function readHudConfig(): HudConfig;
/**
 * Read the HUD configuration and the settings.json object it comes from, in one read. The settings object is null
 * when the file is missing or unreadable. It is returned beside the config, never inside it, so it is never written back.
 */
export declare function readHudConfigWithSettings(): {
    config: HudConfig;
    settings: Record<string, unknown> | null;
};
/**
 * Write HUD configuration to ~/.claude/settings.json (omcHud key)
 */
export declare function writeHudConfig(config: HudConfig): boolean;
/**
 * Apply a preset to the configuration
 */
export declare function applyPreset(preset: HudConfig["preset"]): HudConfig;
/**
 * Initialize HUD state with cleanup of stale/orphaned tasks.
 * Should be called on HUD startup.
 */
export declare function initializeHUDState(directory?: string, sessionId?: string): Promise<void>;
