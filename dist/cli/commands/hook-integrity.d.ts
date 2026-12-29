export interface HookIntegrityOptions {
    /** Plugin root; CLAUDE_PLUGIN_ROOT, then the plugin root above this module (the built CLI sits in <plugin>/bridge), by default. */
    root?: string;
    /** Print the entries as JSON (verify only). */
    json?: boolean;
}
/**
 * The first directory at or above `fromDir` that holds hooks/hooks.json, or null. The built CLI (bridge/cli.cjs) and the source
 * (src/cli/commands) both reach the plugin root this way, as libraryDir in moa.ts does.
 */
export declare function packagePluginRoot(fromDir: string): string | null;
/** The plugin root above the module at `moduleUrl`: the built CLI sits in <plugin>/bridge, the source in src/cli/commands. */
export declare function defaultPluginRoot(moduleUrl: string): string | null;
/** Runs `omc hook-integrity verify`. Returns 1 when a script is tampered, when nothing is listed, or when no root is found. */
export declare function hookIntegrityVerifyCommand(options?: HookIntegrityOptions): Promise<number>;
/**
 * Runs `omc hook-integrity store`: writes the baseline of the plugin root, replacing an existing one. Returns 0, or 1 when a
 * directory without hooks.json (a standalone install) has no baseline whose file list it could keep, or when no root is found.
 */
export declare function hookIntegrityStoreCommand(options?: HookIntegrityOptions): Promise<number>;
